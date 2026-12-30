import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { getCodexClientVersion, refreshCodexClientVersion } from '../codexClientVersion'

const OFFICIAL = 'https://registry.npmjs.org/@openai/codex/latest'
const MIRROR = 'https://registry.npmmirror.com/@openai/codex/latest'
const DAY = 24 * 60 * 60 * 1000

const fetchMock = vi.mocked(net.fetch)

/** Answer each registry with a version, or fail it when none is given. */
function npmAnswers(versions: { official?: string; mirror?: string }) {
  fetchMock.mockImplementation(async (input) => {
    const version = input === OFFICIAL ? versions.official : input === MIRROR ? versions.mirror : undefined
    if (!version) throw new Error('net::ERR_CONNECTION_TIMED_OUT')
    return Response.json({ name: '@openai/codex', version })
  })
}

let builtIn: string

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T00:00:00Z') })
  application.get('CacheService').deletePersist('codex.client_version')
  npmAnswers({})
  builtIn = await refreshCodexClientVersion()
  application.get('CacheService').deletePersist('codex.client_version')
  fetchMock.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('refreshCodexClientVersion', () => {
  it('reports the latest npm release', async () => {
    npmAnswers({ official: '99.1.0' })

    await expect(refreshCodexClientVersion()).resolves.toBe('99.1.0')
    expect(getCodexClientVersion()).toBe('99.1.0')
  })

  it('asks the mirror when the official registry cannot be reached', async () => {
    npmAnswers({ mirror: '99.2.0' })

    await expect(refreshCodexClientVersion()).resolves.toBe('99.2.0')
  })

  it('keeps the last known release when no registry can be reached', async () => {
    npmAnswers({ official: '99.1.0' })
    await refreshCodexClientVersion()
    npmAnswers({})

    await expect(refreshCodexClientVersion()).resolves.toBe('99.1.0')
  })

  it.each(['0.1.0', '99.0.0-alpha.1', 'latest'])('keeps the built-in version when npm answers %s', async (version) => {
    npmAnswers({ official: version, mirror: version })

    await expect(refreshCodexClientVersion()).resolves.toBe(builtIn)
  })
})

describe('getCodexClientVersion', () => {
  it('answers a chat request at once and uses the looked-up release for later ones', async () => {
    npmAnswers({ official: '99.1.0' })

    expect(getCodexClientVersion()).toBe(builtIn)
    await vi.waitFor(() => expect(getCodexClientVersion()).toBe('99.1.0'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('looks the release up again after a day, also when the last lookup failed', async () => {
    const checkedAt = Date.now()
    getCodexClientVersion()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    vi.setSystemTime(checkedAt + DAY - 1)
    getCodexClientVersion()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    npmAnswers({ official: '99.1.0' })
    vi.setSystemTime(checkedAt + DAY)
    getCodexClientVersion()
    await vi.waitFor(() => expect(getCodexClientVersion()).toBe('99.1.0'))
  })
})
