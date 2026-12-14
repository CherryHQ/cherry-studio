import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { DeepSeekHarnessPluginInventory } from '@shared/ipc/schemas/deepSeekHarness'

import { DeepSeekHarnessPlugins } from '../DeepSeekHarnessPlugins'

vi.unmock('@cherrystudio/ui')

const teams = { name: '@nanmicoder/dsh-agent-teams', spec: '0.1.33', profile: 'web' }
const roster = { name: '@stofone/dsh-agent-roster', spec: '1.38.2', profile: 'desktop' }

let inventory: DeepSeekHarnessPluginInventory
let request: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  inventory = { installed: [], available: [teams, roster] }
  request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
    if (route === 'deepseek_harness.plugin.list') return inventory as never
    if (route === 'deepseek_harness.plugin.sync') {
      const { names } = input as { names: string[] }
      inventory = {
        installed: [{ ...teams, profile: 'acp' }],
        available: inventory.available.filter(({ name }) => name !== teams.name)
      }
      return names.map((name) =>
        name === teams.name ? { name, success: true } : { name, success: false, message: 'dsh: pnpm was not found' }
      ) as never
    }
    throw new Error(`Unexpected route ${route}`)
  })
})

it('lists plugins from other profiles and syncs them into Cherry Studio, keeping each failure visible', async () => {
  const user = userEvent.setup()
  render(<DeepSeekHarnessPlugins />)

  await user.click(screen.getByRole('button', { name: 'DeepSeek Harness 插件' }))
  const dialog = await screen.findByRole('dialog')
  const available = within(dialog).getByRole('region', { name: '已安装在其他 profile' })
  expect(within(available).getByText(teams.name)).toBeVisible()
  expect(within(available).getByText('来自 web profile · 0.1.33')).toBeVisible()

  await user.click(within(available).getByRole('button', { name: '全部同步' }))

  expect(request).toHaveBeenCalledWith('deepseek_harness.plugin.sync', { names: [teams.name, roster.name] })
  const installed = within(dialog).getByRole('region', { name: '已安装到 Cherry Studio' })
  expect(await within(installed).findByText(teams.name)).toBeVisible()
  expect(within(available).queryByText(teams.name)).not.toBeInTheDocument()
  expect(within(available).getByRole('alert')).toHaveTextContent('dsh: pnpm was not found')
})
