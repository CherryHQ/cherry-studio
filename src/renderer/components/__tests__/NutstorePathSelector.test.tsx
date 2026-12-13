import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { NutstorePathSelector } from '../NutstorePathSelector'

vi.unmock('@cherrystudio/ui')

function dir(path: string): Nutstore.FileStat {
  return { path, basename: path.split('/').at(-1) ?? path, isDir: true }
}

describe('NutstorePathSelector', () => {
  it('keeps the current directory listing when an earlier ls resolves late', async () => {
    const user = userEvent.setup()
    const pending = new Map<string, (items: Nutstore.FileStat[]) => void>()
    const fs: Nutstore.Fs = {
      ls: (path) =>
        path === '/'
          ? [dir('/a'), dir('/b')]
          : new Promise((resolve) => {
              pending.set(path, resolve)
            }),
      mkdirs: async () => {}
    }

    render(<NutstorePathSelector fs={fs} onConfirm={vi.fn()} onCancel={vi.fn()} />)

    await user.click(await screen.findByText('a'))
    await user.click(screen.getByText('b'))

    await act(async () => pending.get('/b')?.([dir('/b/from-b')]))
    await act(async () => pending.get('/a')?.([dir('/a/from-a')]))

    expect(screen.getByText('from-b')).toBeInTheDocument()
    expect(screen.queryByText('from-a')).not.toBeInTheDocument()
  })
})
