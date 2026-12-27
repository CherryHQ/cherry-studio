import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { WorkspaceIconQuery } from '@shared/ipc/schemas/workspaceIcon'

import { WorkspaceIcon } from '../WorkspaceIcon'

const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request, on: () => () => {} } }))

const query = 'ai.agent.workspace.icon.query'
const forget = 'ai.agent.workspace.icon.forget'

function mockViewport() {
  request.mockClear()
  const targets = new Map<Element, (entries: unknown[]) => void>()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly notify: (entries: unknown[]) => void) {}
      observe = (target: Element) => targets.set(target, this.notify)
      unobserve = (target: Element) => targets.delete(target)
      disconnect = () => {
        for (const [target, notify] of targets) if (notify === this.notify) targets.delete(target)
      }
    }
  )
  return (...rows: Element[]) =>
    act(async () => {
      for (const [target, notify] of targets)
        notify([{ target, isIntersecting: rows.some((row) => row.contains(target)) }])
    })
}

describe('WorkspaceIcon', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('stops discovery for a fixed folder, resumes on automatic and hides stale artwork while replacing it', async () => {
    const showOnly = mockViewport()
    const found = { workspaceId: 'a', status: 'found', revision: 1, thumbnail: 'data:image/webp;base64,Ag==' }
    const updated = { ...found, revision: 2, thumbnail: 'data:image/webp;base64,Aw==' }
    request.mockResolvedValue([found])
    const icon = (value: string | null) => <WorkspaceIcon workspaceId="a" current open icon={value} />
    const view = render(icon(null))
    await showOnly()
    expect(request).not.toHaveBeenCalled()
    await showOnly(view.container)
    expect(await view.findByAltText('')).toHaveAttribute('src', found.thumbnail)

    view.rerender(icon('lucide:folder'))
    await waitFor(() => expect(request).toHaveBeenCalledWith(forget, { workspaceIds: ['a'] }))
    request.mockClear()
    await showOnly(view.container)
    expect(view.queryByAltText('')).not.toBeInTheDocument()
    expect(request).not.toHaveBeenCalled()

    request.mockResolvedValue([updated])
    view.rerender(icon(null))
    await showOnly(view.container)
    expect(await view.findByAltText('')).toHaveAttribute('src', updated.thumbnail)

    const pending = Promise.withResolvers<unknown[]>()
    request.mockReturnValueOnce(pending.promise)
    view.rerender(icon('project:build/icon.png'))
    expect(view.queryByAltText('')).not.toBeInTheDocument()
    pending.resolve([{ ...found, revision: 3 }])
    const image = await view.findByAltText('')
    expect(image).toHaveAttribute('src', found.thumbnail)
    fireEvent.error(image)
    // The decorative fallback has no accessible name and must reflect the open folder.
    expect(view.container.querySelector('svg.lucide-folder-open')).toBeInTheDocument()
  })

  it.each([10, 50, 100, 500])(
    'queries only visible automatic and pinned file icons across %i projects',
    async (count) => {
      const showOnly = mockViewport()
      vi.useFakeTimers()
      request.mockImplementation(async (route, input) =>
        route === query
          ? input.items.map(({ workspaceId }: WorkspaceIconQuery) => ({ workspaceId, revision: 1, status: 'missing' }))
          : undefined
      )
      const ids = Array.from({ length: count }, (_, i) => `project-${i}`)
      const choices = [null, 'project:icon.png', null, 'lucide:folder', 'lucide:code', 'emoji:🍎']
      const extra = render(<WorkspaceIcon workspaceId="removed" />)
      const view = render(
        <ul>
          {ids.map((id, index) => (
            <li key={id}>
              {id}
              <WorkspaceIcon workspaceId={id} icon={choices[index]} />
            </li>
          ))}
        </ul>
      )
      extra.unmount()
      const rows = view.getAllByText(/^project-/)
      await showOnly()
      expect(request).not.toHaveBeenCalled()
      await showOnly(...rows.slice(0, choices.length))
      expect(request).toHaveBeenCalledExactlyOnceWith(query, { items: expect.any(Array) })
      expect(request.mock.calls[0][1].items.map((item: WorkspaceIconQuery) => item.workspaceId).sort()).toEqual(
        ids.slice(0, 3)
      )

      request.mockClear()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(request).not.toHaveBeenCalled()
      await showOnly(...rows.slice(1, choices.length), rows[count - 1])
      expect(request).toHaveBeenCalledTimes(2)
      expect(request).toHaveBeenCalledWith(forget, { workspaceIds: [ids[0]] })
      expect(request).toHaveBeenCalledWith(query, { items: [expect.objectContaining({ workspaceId: ids[count - 1] })] })
    }
  )

  it.each([14, 16, 18])('keeps the same footprint across icon changes and URL failure at size=%i', (size) => {
    const dimensions = { width: `${size}px`, height: `${size}px` }
    const icon = (value?: string) => <WorkspaceIcon size={size} icon={value} />
    const view = render(icon())
    // These decorative glyphs have no accessible name. A fallback must keep the row's icon dimensions.
    expect(view.container.querySelector('svg.lucide-folder')).toHaveStyle(dimensions)
    view.rerender(icon('lucide:rocket'))
    expect(view.container.querySelector('svg.lucide-rocket')).toHaveStyle(dimensions)
    view.rerender(icon('emoji:🚀'))
    expect(view.getByText('🚀')).toHaveStyle(dimensions)
    view.rerender(icon('url:https://avatars.githubusercontent.com/u/1?s=64'))
    const image = view.getByAltText('')
    expect(image).toHaveStyle(dimensions)
    fireEvent.error(image)
    expect(view.container.querySelector('svg.lucide-folder')).toHaveStyle(dimensions)
  })
})
