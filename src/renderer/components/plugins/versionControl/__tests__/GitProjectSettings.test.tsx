// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { GitProjectSettings } from '../GitProjectSettings'

let storedMode = 'worktree'
const rpc = {
  project: {
    getDefaultMode: async () => ({ mode: storedMode }),
    setDefaultMode: async ({ mode }: { mode: string }) => {
      storedMode = mode
      return { mode }
    }
  }
}

vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  usePluginRpcClient: () => rpc,
  usePluginTranslation: () => ({ t: (key: string) => key })
}))

afterEach(cleanup)
HTMLElement.prototype.scrollIntoView = () => {}

it.each([
  ['worktree', 'current', 'worktree.label', 'project.default_mode.current_checkout'],
  ['current', 'worktree', 'project.default_mode.current_checkout', 'worktree.label']
])('discards a change from %s to %s on cancel and only persists it on Save', async (initial, next, label, target) => {
  storedMode = initial
  const pending = new Set<() => Promise<boolean>>()
  const registerSave = (save: () => Promise<boolean>) => {
    pending.add(save)
    return () => {
      pending.delete(save)
    }
  }
  const settings = <GitProjectSettings workspaceId="project" workspacePath="/repo" registerSave={registerSave} />
  const changeMode = async () => {
    await screen.findByText(label)
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('option', { name: target }))
  }
  const view = render(settings)
  await changeMode()
  view.unmount()
  expect(storedMode).toBe(initial)
  expect(pending.size).toBe(0)

  render(settings)
  await changeMode()
  await act(async () => {
    for (const save of pending) await save()
  })
  expect(storedMode).toBe(next)
})
