import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { McpProviderKey } from '@renderer/utils/mcpDiscovery'

import { MarketplaceMcpSources } from '../MarketplaceMcpSources'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/hooks/useMcpServer', () => ({ useMcpServers: () => ({ mcpServers: [], addMcpServer: vi.fn() }) }))
function Sources() {
  const [providerKey, setProviderKey] = useState<McpProviderKey>()
  return <MarketplaceMcpSources query="" providerKey={providerKey} onProviderChange={setProviderKey} />
}

beforeEach(async () => {
  await i18next.changeLanguage('en-us')
  MockUseCacheUtils.resetMocks()
  localStorage.clear()
})
afterEach(cleanup)

it('configures a provider inside Marketplace and retains its saved API key when reopened', async () => {
  const user = userEvent.setup()
  localStorage.setItem('modelscope_token', 'saved-token')
  render(<Sources />)
  const configure = screen.getByRole('button', { name: 'Configure: ModelScope' })
  await user.click(configure)
  expect(screen.getByRole('dialog', { name: 'ModelScope' })).toBeVisible()
  const token = await screen.findByDisplayValue('saved-token')
  await user.clear(token)
  await user.type(token, 'replacement-token')
  expect(localStorage.getItem('modelscope_token')).toBe('replacement-token')
  await user.click(screen.getByRole('button', { name: /^Close$/ }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(configure).toHaveFocus()
  await user.click(configure)
  expect(await screen.findByDisplayValue('replacement-token')).toBeVisible()
})
