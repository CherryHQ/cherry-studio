import { expect, it, vi } from 'vitest'

import { createResourcePool, leaseResource } from '../src'

it('shares startup, reserves both references and joins concurrent final release', async () => {
  const close = vi.fn(async () => {})
  const start = vi.fn(async () => ({ ownership: 'owned' as const, resource: {}, close }))
  const pool = createResourcePool('auto', 'shared', { shared: start })
  const [a, b] = await Promise.all([pool.acquire(), pool.acquire()])
  expect(start).toHaveBeenCalledTimes(1)
  expect(a.resource).toBe(b.resource)
  await Promise.all([a.release(), a.release()])
  expect(close).not.toHaveBeenCalled()
  const retiring = b.release()
  await expect(pool.acquire()).rejects.toThrow('closing')
  await Promise.all([retiring, b.release()])
  expect(close).toHaveBeenCalledTimes(1)
  const next = await pool.acquire()
  expect(next.resource).not.toBe(a.resource)
  await next.release()
})

it('recovers from failed startup and retries failed retirement without lending a broken backend', async () => {
  const close = vi.fn(async () => {}).mockRejectedValueOnce(new Error('join failed'))
  const shared = vi
    .fn(async () => ({ ownership: 'owned' as const, resource: {}, close }))
    .mockRejectedValueOnce(new Error('spawn failed'))
  const pool = createResourcePool('shared', 'isolated', { shared })
  const attempts = await Promise.allSettled([pool.acquire(), pool.acquire()])
  expect(attempts.map((a) => a.status)).toEqual(['rejected', 'rejected'])
  const lease = await pool.acquire()
  await expect(lease.release()).rejects.toThrow('join failed')
  await expect(pool.acquire()).rejects.toThrow('closing')
  await lease.release()
  expect(close).toHaveBeenCalledTimes(2)
  const next = await pool.acquire()
  await next.release()
})

it('separates isolated owners and leaves a borrowed in-process backend running', async () => {
  const isolated = () => ({ ownership: 'owned' as const, resource: {}, close: vi.fn(async () => {}) })
  const host = { shutdown: vi.fn() }
  const factories = { isolated, 'in-process': () => ({ ownership: 'borrowed' as const, resource: host }) }
  const pool = createResourcePool('auto', 'isolated', factories)
  const a = await pool.acquire()
  const b = await pool.acquire()
  expect(a.resource).not.toBe(b.resource)
  await a.release()
  await b.release()
  const local = await createResourcePool('in-process', 'isolated', factories).acquire()
  expect(local.resource).toBe(host)
  expect(local.ownership).toBe('borrowed')
  await local.release()
  expect(host.shutdown).not.toHaveBeenCalled()
  expect(() => createResourcePool('shared', 'isolated', factories)).toThrow('Unsupported')
})

it('joins release of an adopted owner and leaves borrowed resources with the host', async () => {
  const close = vi.fn(async () => {}).mockRejectedValueOnce(new Error('retry'))
  const resource = { close }
  const borrowed = leaseResource('in-process', { ownership: 'borrowed', resource })
  await borrowed.release()
  expect(close).not.toHaveBeenCalled()
  const owned = leaseResource('isolated', { ownership: 'owned', resource, close })
  const first = owned.release()
  expect(owned.release()).toBe(first)
  await expect(first).rejects.toThrow('retry')
  await owned.release()
  await owned.release()
  expect(close).toHaveBeenCalledTimes(2)
})
