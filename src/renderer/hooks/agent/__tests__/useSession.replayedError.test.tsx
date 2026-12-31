import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import { useSession } from '../useSession'

vi.unmock('@data/hooks/useDataApi')

const get = vi.mocked(dataApiService.get)
const notFound = () => DataApiErrorFactory.notFound('Session', 'session-a')

describe('useSession after an earlier request for the same session failed', () => {
  let cache: Map<string, any>
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ provider: () => cache, shouldRetryOnError: false }}>{children}</SWRConfig>
  )
  const failOnce = async () => {
    get.mockRejectedValueOnce(notFound())
    const first = renderHook(() => useSession('session-a'), { wrapper })
    await waitFor(() => expect(first.result.current.error).toBeDefined())
    first.unmount()
  }

  beforeEach(() => {
    cache = new Map()
    get.mockReset()
  })

  it('never reports the old error for a session that is back', async () => {
    await failOnce()
    get.mockResolvedValue({ id: 'session-a', name: 'Restored' })

    const seen: Array<{ error: unknown; isLoading: boolean }> = []
    const { result } = renderHook(
      () => {
        const value = useSession('session-a')
        seen.push({ error: value.error, isLoading: value.isLoading })
        return value
      },
      { wrapper }
    )

    await waitFor(() => expect(result.current.session?.name).toBe('Restored'))
    expect(seen[0]).toEqual({ error: undefined, isLoading: true })
    expect(seen.every(({ error }) => error === undefined)).toBe(true)
    expect(result.current.isLoading).toBe(false)
  })

  it('never reports the old error when switching back to the session', async () => {
    await failOnce()
    get.mockImplementation(async (path) => ({ id: String(path).split('/').at(-1) }))

    const errors: unknown[] = []
    const { result, rerender } = renderHook(
      ({ id }) => {
        const value = useSession(id)
        errors.push(value.error)
        return value
      },
      { wrapper, initialProps: { id: 'session-b' } }
    )
    await waitFor(() => expect(result.current.session?.id).toBe('session-b'))
    rerender({ id: 'session-a' })

    await waitFor(() => expect(result.current.session?.id).toBe('session-a'))
    expect(errors.every((error) => error === undefined)).toBe(true)
  })

  it.each([
    ['is back', () => get.mockResolvedValue({ id: 'session-a', name: 'Restored' }), 'Restored', false],
    ['is still missing', () => get.mockRejectedValue(notFound()), undefined, true]
  ])('asks again when another view still shows the old error and the session %s', async (_name, serve, name, fails) => {
    get.mockRejectedValueOnce(notFound())
    const first = renderHook(() => useSession('session-a'), { wrapper })
    await waitFor(() => expect(first.result.current.error).toBeDefined())
    serve()

    const second = renderHook(() => useSession('session-a'), { wrapper })

    await waitFor(() => expect(second.result.current.isLoading).toBe(false))
    expect(second.result.current.session?.name).toBe(name)
    expect(second.result.current.error !== undefined).toBe(fails)
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('reports a session that is still missing once the new request settles', async () => {
    await failOnce()
    const error = notFound()
    get.mockRejectedValue(error)

    const { result } = renderHook(() => useSession('session-a'), { wrapper })

    await waitFor(() => expect(result.current.error).toBe(error))
    expect(result.current.isLoading).toBe(false)
  })
})
