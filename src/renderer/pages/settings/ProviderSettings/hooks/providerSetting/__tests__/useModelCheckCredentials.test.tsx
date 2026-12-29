import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  cherryInAvailabilityService,
  hashAvailabilityFingerprint
} from '@renderer/services/cherryInAvailabilityService'
import type { Model } from '@shared/data/types/model'
import type { ApiKeyEntry } from '@shared/data/types/provider'

import { useModelCheckCredentials } from '../useModelCheckCredentials'

/** Mirrors the hook's credential fingerprint so tests can mint summaries under a known set. */
function fingerprintOf(entries: readonly ApiKeyEntry[]): string {
  return hashAvailabilityFingerprint(
    JSON.stringify(entries.map(({ id, key, label, isEnabled }) => ({ id, key, isEnabled, label: label ?? '' })))
  )
}

const useProviderApiKeysMock = vi.fn()
const useProviderByIdMock = vi.fn()
const useAuthenticationApiKeyMock = vi.fn()
const useProviderMetaMock = vi.fn()
const commitInputApiKeyNowMock = vi.fn()
const refetchApiKeysMock = vi.fn()

let apiKeyEntries: ApiKeyEntry[]
let hasPendingSync = false
let inputApiKey = 'sk-primary,sk-backup'

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderById: (...args: any[]) => useProviderByIdMock(...args),
  useProviderApiKeys: (...args: any[]) => useProviderApiKeysMock(...args)
}))

vi.mock('../useAuthenticationApiKey', () => ({
  useAuthenticationApiKey: () => useAuthenticationApiKeyMock()
}))

vi.mock('../useProviderMeta', () => ({
  useProviderMeta: (...args: any[]) => useProviderMetaMock(...args)
}))

describe('useModelCheckCredentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockCacheUtils.resetMocks()
    apiKeyEntries = [
      { id: 'key-1', key: 'sk-primary', label: 'Primary', isEnabled: true },
      { id: 'key-2', key: 'sk-backup', label: 'Backup', isEnabled: true }
    ]
    hasPendingSync = false
    inputApiKey = 'sk-primary,sk-backup'
    useProviderByIdMock.mockReturnValue({ provider: { id: 'openai', name: 'OpenAI' } })
    useProviderApiKeysMock.mockImplementation(() => ({
      data: { keys: apiKeyEntries },
      refetch: refetchApiKeysMock
    }))
    useAuthenticationApiKeyMock.mockImplementation(() => ({
      commitInputApiKeyNow: commitInputApiKeyNowMock,
      hasPendingSync,
      inputApiKey
    }))
    useProviderMetaMock.mockReturnValue({ isApiKeyFieldVisible: true })
    commitInputApiKeyNowMock.mockResolvedValue(undefined)
    refetchApiKeysMock.mockImplementation(async () => ({ keys: apiKeyEntries }))
  })

  it('saves and refetches before resolving the latest selected credential', async () => {
    const refreshedEntry = { id: 'key-2', key: 'sk-refreshed', label: 'Refreshed', isEnabled: true }
    refetchApiKeysMock.mockResolvedValueOnce({ keys: [apiKeyEntries[0], refreshedEntry] })
    const { result } = renderHook(() => useModelCheckCredentials('openai'))

    const prepared = await result.current.prepareCredentials(
      { mode: 'single', keyId: 'key-2' },
      new AbortController().signal
    )
    expect(prepared).toEqual({
      credentials: [{ kind: 'api-key', entry: refreshedEntry }],
      totalEnabledKeyCount: 2,
      // The refreshed key value differs from the rendered list, so prior
      // evidence collected under the old credential set is reported stale.
      credentialSetChanged: true,
      credentialFingerprint: fingerprintOf([apiKeyEntries[0], refreshedEntry])
    })
    // Only the digest leaves preparation — never plaintext key material.
    expect(prepared.credentialFingerprint).not.toContain('sk-')

    expect(commitInputApiKeyNowMock.mock.invocationCallOrder[0]).toBeLessThan(
      refetchApiKeysMock.mock.invocationCallOrder[0]
    )
  })

  it('identifies save failures before stopping credential preparation', async () => {
    const error = new Error('save failed')
    commitInputApiKeyNowMock.mockRejectedValueOnce(error)
    const { result } = renderHook(() => useModelCheckCredentials('openai'))

    await expect(
      result.current.prepareCredentials({ mode: 'all' }, new AbortController().signal)
    ).rejects.toMatchObject({ name: 'ModelCheckCredentialsSaveError', cause: error })
    expect(refetchApiKeysMock).not.toHaveBeenCalled()
  })

  it('accepts the credential refresh caused by its own preparation', async () => {
    let resolveRefetch!: (value: { keys: ApiKeyEntry[] }) => void
    refetchApiKeysMock.mockReturnValueOnce(
      new Promise<{ keys: ApiKeyEntry[] }>((resolve) => {
        resolveRefetch = resolve
      })
    )
    const { result, rerender } = renderHook(() => useModelCheckCredentials('openai'))

    let preparation!: Promise<unknown>
    act(() => {
      preparation = result.current.prepareCredentials({ mode: 'all' }, new AbortController().signal)
    })
    await waitFor(() => expect(refetchApiKeysMock).toHaveBeenCalled())

    apiKeyEntries = apiKeyEntries.map((entry) =>
      entry.id === 'key-1' ? { ...entry, label: 'Saved during preparation' } : entry
    )
    rerender()

    await act(async () => {
      resolveRefetch({ keys: apiKeyEntries })
      await preparation
    })

    expect(result.current.credentialChangeVersion).toBe(0)
    // The label change was discovered by preparation, so completed rows from
    // the old set are dropped via the discovery version instead of aborting.
    expect(result.current.credentialDiscoveryVersion).toBe(1)
  })

  it('invalidates enablement and credential identity changes', async () => {
    const { result, rerender } = renderHook(() => useModelCheckCredentials('openai'))

    // Toggling a key changes which credentials a probe covers, so prior
    // evidence must be invalidated (a newly enabled key may succeed).
    apiKeyEntries = apiKeyEntries.map((entry, index) => (index === 0 ? { ...entry, isEnabled: false } : entry))
    rerender()
    await waitFor(() => expect(result.current.credentialChangeVersion).toBe(1))

    apiKeyEntries = apiKeyEntries.map((entry, index) => (index === 0 ? { ...entry, label: 'Renamed' } : entry))
    rerender()
    await waitFor(() => expect(result.current.credentialChangeVersion).toBe(2))
  })

  it('clears prior summaries when the rendered credential set changes', async () => {
    // A key added through the key-list drawer/OAuth updates the rendered list
    // outside any preparation. The credential owner itself must clear
    // persistent summaries synchronously with the change bump — consumers
    // must not be able to resurrect evidence collected before the key existed
    // by missing the bump.
    const model = {
      id: 'cherryin::model-x',
      providerId: 'cherryin',
      apiModelId: 'model-x',
      name: 'Model X',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    } as unknown as Model
    cherryInAvailabilityService.write({
      modelId: model.id,
      providerId: 'cherryin',
      kind: 'failed',
      checkedAt: 1,
      fingerprint: cherryInAvailabilityService.createModelFingerprint(model),
      errorText: 'model unavailable'
    })
    const { result, rerender } = renderHook(() => useModelCheckCredentials('cherryin'))

    apiKeyEntries = [...apiKeyEntries, { id: 'key-3', key: 'sk-added', label: 'Added', isEnabled: true }]
    rerender()

    await waitFor(() => expect(result.current.credentialChangeVersion).toBe(1))
    expect(cherryInAvailabilityService.read(model.id)).toBeUndefined()
    expect(result.current.credentialDiscoveryVersion).toBe(0)
  })

  it('invalidates every pending credential draft edit', async () => {
    const { result, rerender } = renderHook(() => useModelCheckCredentials('openai'))

    hasPendingSync = true
    inputApiKey = 'sk-edited,sk-backup'
    rerender()
    await waitFor(() => expect(result.current.credentialChangeVersion).toBe(1))

    inputApiKey = 'sk-edited-again,sk-backup'
    rerender()
    await waitFor(() => expect(result.current.credentialChangeVersion).toBe(2))
  })

  it('invalidates prior evidence when the refreshed selection is unavailable', async () => {
    // The refreshed list disables the selected key, so resolution throws
    // before any probe runs. The refreshed fingerprint must not be accepted:
    // stale health summaries from the previous credential set are invalidated.
    // Invalidation rides the discovery version, not the change version, so
    // the failure toast reporting this error is not dismissed by its own bump.
    const refreshed = apiKeyEntries.map((entry) => (entry.id === 'key-2' ? { ...entry, isEnabled: false } : entry))
    refetchApiKeysMock.mockResolvedValueOnce({ keys: refreshed })
    const { result, rerender } = renderHook(() => useModelCheckCredentials('openai'))

    await expect(
      result.current.prepareCredentials({ mode: 'single', keyId: 'key-2' }, new AbortController().signal)
    ).rejects.toMatchObject({ code: 'api_key_unavailable', credentialSetChanged: true })

    apiKeyEntries = refreshed
    rerender()
    expect(result.current.credentialChangeVersion).toBe(0)
    await waitFor(() => expect(result.current.credentialDiscoveryVersion).toBe(1))
  })

  it('reports an added key first seen by preparation and clears prior summaries', async () => {
    // A key was added while the rendered list was stale (its refresh failed
    // or a concurrent preparation suppressed the bump). Preparation is the
    // first observer of the new set: evidence collected before the key
    // existed must not keep models disabled, while this run proceeds.
    const model = {
      id: 'cherryin::model-x',
      providerId: 'cherryin',
      apiModelId: 'model-x',
      name: 'Model X',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    } as unknown as Model
    cherryInAvailabilityService.write({
      modelId: model.id,
      providerId: 'cherryin',
      kind: 'failed',
      checkedAt: 1,
      fingerprint: cherryInAvailabilityService.createModelFingerprint(model),
      errorText: 'model unavailable'
    })
    const addedKey = { id: 'key-3', key: 'sk-added', label: 'Added', isEnabled: true }
    refetchApiKeysMock.mockResolvedValueOnce({ keys: [...apiKeyEntries, addedKey] })
    const { result } = renderHook(() => useModelCheckCredentials('cherryin'))

    await act(async () => {
      await expect(
        result.current.prepareCredentials({ mode: 'single', keyId: 'key-1' }, new AbortController().signal)
      ).resolves.toMatchObject({ totalEnabledKeyCount: 3, credentialSetChanged: true })
    })

    expect(cherryInAvailabilityService.read(model.id)).toBeUndefined()
    expect(result.current.credentialChangeVersion).toBe(0)
    expect(result.current.credentialDiscoveryVersion).toBe(1)
  })

  it('invalidates prior summaries when a key lands while preparation fails to save', async () => {
    // The key is added (and the rendered list catches up) while a preparation
    // is still saving the pending key. The fingerprint effect accepts the new
    // set silently because preparation is in flight, and the save then fails
    // before any refetch/resolution could discover the change. A later check
    // starts from the already-updated rendered list, so it must not need to
    // rediscover the change to drop evidence collected before the key existed.
    const model = {
      id: 'cherryin::model-x',
      providerId: 'cherryin',
      apiModelId: 'model-x',
      name: 'Model X',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    } as unknown as Model
    cherryInAvailabilityService.write({
      modelId: model.id,
      providerId: 'cherryin',
      kind: 'failed',
      checkedAt: 1,
      fingerprint: cherryInAvailabilityService.createModelFingerprint(model),
      errorText: 'model unavailable'
    })
    let rejectCommit!: (error: unknown) => void
    commitInputApiKeyNowMock.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectCommit = reject
      })
    )
    const { result, rerender } = renderHook(() => useModelCheckCredentials('cherryin'))

    let preparation!: Promise<unknown>
    act(() => {
      preparation = result.current.prepareCredentials({ mode: 'single', keyId: 'key-1' }, new AbortController().signal)
    })
    apiKeyEntries = [...apiKeyEntries, { id: 'key-3', key: 'sk-added', label: 'Added', isEnabled: true }]
    rerender()

    await act(async () => {
      rejectCommit(new Error('save failed'))
      await expect(preparation).rejects.toMatchObject({ name: 'ModelCheckCredentialsSaveError' })
    })

    expect(cherryInAvailabilityService.read(model.id)).toBeUndefined()
    expect(result.current.credentialChangeVersion).toBe(0)
    expect(result.current.credentialDiscoveryVersion).toBe(1)

    // A later check of another model with the originally failing key sees the
    // same rendered/refreshed set; the earlier invalidation must stick.
    await act(async () => {
      await expect(
        result.current.prepareCredentials({ mode: 'single', keyId: 'key-1' }, new AbortController().signal)
      ).resolves.toMatchObject({ totalEnabledKeyCount: 3, credentialSetChanged: false })
    })
    expect(cherryInAvailabilityService.read(model.id)).toBeUndefined()
    expect(result.current.credentialDiscoveryVersion).toBe(1)
  })

  it('invalidates prior summaries when a key lands while the refetch fails', async () => {
    const model = {
      id: 'cherryin::model-x',
      providerId: 'cherryin',
      apiModelId: 'model-x',
      name: 'Model X',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    } as unknown as Model
    cherryInAvailabilityService.write({
      modelId: model.id,
      providerId: 'cherryin',
      kind: 'failed',
      checkedAt: 1,
      fingerprint: cherryInAvailabilityService.createModelFingerprint(model),
      errorText: 'model unavailable'
    })
    let rejectRefetch!: (error: unknown) => void
    refetchApiKeysMock.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectRefetch = reject
      })
    )
    const { result, rerender } = renderHook(() => useModelCheckCredentials('cherryin'))

    let preparation!: Promise<unknown>
    act(() => {
      preparation = result.current.prepareCredentials({ mode: 'single', keyId: 'key-1' }, new AbortController().signal)
    })
    await waitFor(() => expect(refetchApiKeysMock).toHaveBeenCalled())

    apiKeyEntries = [...apiKeyEntries, { id: 'key-3', key: 'sk-added', label: 'Added', isEnabled: true }]
    rerender()

    await act(async () => {
      rejectRefetch(new Error('refresh failed'))
      await expect(preparation).rejects.toThrow('refresh failed')
    })

    expect(cherryInAvailabilityService.read(model.id)).toBeUndefined()
    expect(result.current.credentialChangeVersion).toBe(0)
    expect(result.current.credentialDiscoveryVersion).toBe(1)
  })

  it('keeps prior evidence untouched when the refreshed set is unchanged', async () => {
    const { result } = renderHook(() => useModelCheckCredentials('openai'))

    await expect(
      result.current.prepareCredentials({ mode: 'all' }, new AbortController().signal)
    ).resolves.toMatchObject({ totalEnabledKeyCount: 2, credentialSetChanged: false })

    expect(result.current.credentialDiscoveryVersion).toBe(0)
  })

  it('refuses a snapshot that a concurrent credential move has overtaken', async () => {
    // The rendered list moves to a third key while preparation's refetch
    // still returns the original two: probing from that snapshot would
    // ignore the newest credential, so preparation fails closed instead.
    let resolveRefetch!: (value: { keys: ApiKeyEntry[] }) => void
    refetchApiKeysMock.mockReturnValueOnce(
      new Promise<{ keys: ApiKeyEntry[] }>((resolve) => {
        resolveRefetch = resolve
      })
    )
    const { result, rerender } = renderHook(() => useModelCheckCredentials('openai'))

    let preparation!: Promise<unknown>
    act(() => {
      preparation = result.current.prepareCredentials({ mode: 'single', keyId: 'key-1' }, new AbortController().signal)
    })
    await waitFor(() => expect(refetchApiKeysMock).toHaveBeenCalled())

    apiKeyEntries = [...apiKeyEntries, { id: 'key-3', key: 'sk-added', label: 'Added', isEnabled: true }]
    rerender()

    await act(async () => {
      resolveRefetch({ keys: apiKeyEntries.slice(0, 2) })
      await expect(preparation).rejects.toMatchObject({
        code: 'api_key_unavailable',
        credentialSetChanged: true
      })
    })
    expect(result.current.credentialDiscoveryVersion).toBe(1)
    expect(result.current.credentialChangeVersion).toBe(0)
  })

  it('rejects summaries from a previous credential set after remounting with a new key', async () => {
    // Model X failed under the original set. The Settings hook unmounts
    // (provider switch), a working key is added elsewhere, and the hook
    // remounts already seeing the new set — no transition is ever observed,
    // so transition-based clearing cannot fire. Mount registration of the
    // current fingerprint must make reads reject the pre-key evidence.
    const model = {
      id: 'cherryin::model-x',
      providerId: 'cherryin',
      apiModelId: 'model-x',
      name: 'Model X',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    } as unknown as Model
    cherryInAvailabilityService.write({
      modelId: model.id,
      providerId: 'cherryin',
      kind: 'failed',
      checkedAt: 1,
      fingerprint: cherryInAvailabilityService.createModelFingerprint(model),
      credentialFingerprint: fingerprintOf(apiKeyEntries),
      errorText: 'model unavailable'
    })

    const first = renderHook(() => useModelCheckCredentials('cherryin'))
    expect(cherryInAvailabilityService.readValid(model)?.kind).toBe('failed')
    first.unmount()

    apiKeyEntries = [...apiKeyEntries, { id: 'key-3', key: 'sk-added', label: 'Added', isEnabled: true }]
    renderHook(() => useModelCheckCredentials('cherryin'))

    expect(cherryInAvailabilityService.readValid(model)).toBeUndefined()
  })

  it('does not bump the change version when a preparation-handled set commits after its failure', async () => {
    // The rendered list moves to a third set while preparation refetches,
    // so resolution reads a different refreshed snapshot and throws. When
    // the refreshed set later commits to the rendered list, the fingerprint
    // effect must stay silent: a change-version bump would close the
    // feedback scope and dismiss the failure toast reporting this error.
    const refreshed = apiKeyEntries.map((entry) => (entry.id === 'key-1' ? { ...entry, isEnabled: false } : entry))
    let resolveRefetch!: (value: { keys: ApiKeyEntry[] }) => void
    refetchApiKeysMock.mockReturnValueOnce(
      new Promise<{ keys: ApiKeyEntry[] }>((resolve) => {
        resolveRefetch = resolve
      })
    )
    const { result, rerender } = renderHook(() => useModelCheckCredentials('openai'))

    let preparation!: Promise<unknown>
    act(() => {
      preparation = result.current.prepareCredentials({ mode: 'single', keyId: 'key-1' }, new AbortController().signal)
    })
    await waitFor(() => expect(refetchApiKeysMock).toHaveBeenCalled())

    // A concurrent edit moves the rendered list to a third set mid-refetch.
    apiKeyEntries = apiKeyEntries.map((entry) => (entry.id === 'key-2' ? { ...entry, label: 'Renamed' } : entry))
    rerender()

    await act(async () => {
      resolveRefetch({ keys: refreshed })
      await expect(preparation).rejects.toMatchObject({
        code: 'api_key_unavailable',
        credentialSetChanged: true
      })
    })

    // The refreshed snapshot now commits to the rendered list.
    apiKeyEntries = refreshed
    rerender()

    expect(result.current.credentialChangeVersion).toBe(0)
    expect(result.current.credentialDiscoveryVersion).toBe(1)
  })
})
