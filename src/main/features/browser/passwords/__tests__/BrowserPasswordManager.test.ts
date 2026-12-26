import { EventEmitter } from 'node:events'

import { systemPreferences } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BrowserPasswordManager, parseRfc4180Csv } from '../BrowserPasswordManager'

function createMockPasswordsSession() {
  const entries = new Map<
    string,
    {
      summary: {
        id: string
        origin: string
        username: string
        displayName?: string
        createdAt: number
        lastUsedAt?: number
        blockedByUser: boolean
      }
      password: string
    }
  >()
  let enabled = false

  const ses = {
    passwords: {
      enable: vi.fn(() => {
        enabled = true
      }),
      listSummaries: vi.fn(async (filter?: { origin?: string }) => {
        const list = [...entries.values()].map((e) => ({ ...e.summary }))
        return filter?.origin ? list.filter((item) => item.origin === filter.origin) : list
      }),
      getSecret: vi.fn(async (id: string) => {
        const rec = entries.get(id)
        return rec ? { ...rec.summary, password: rec.password } : null
      }),
      save: vi.fn(async (entry: { origin: string; username: string; password: string; displayName?: string }) => {
        const id = `cred-${entries.size + 1}`
        const summary = {
          id,
          origin: entry.origin,
          username: entry.username,
          ...(entry.displayName ? { displayName: entry.displayName } : {}),
          createdAt: Date.now(),
          blockedByUser: false
        }
        entries.set(id, { summary, password: entry.password })
        return summary
      }),
      remove: vi.fn(async (id: string) => {
        entries.delete(id)
      }),
      importEntries: vi.fn(
        async (list: Array<{ origin: string; username: string; password: string; displayName?: string }>) => {
          let imported = 0
          let skipped = 0
          for (const item of list) {
            const dup = [...entries.values()].some(
              (e) => e.summary.origin === item.origin && e.summary.username === item.username
            )
            if (dup) {
              skipped++
              continue
            }
            const id = `cred-${entries.size + 1}`
            entries.set(id, {
              summary: {
                id,
                origin: item.origin,
                username: item.username,
                ...(item.displayName ? { displayName: item.displayName } : {}),
                createdAt: Date.now(),
                blockedByUser: false
              },
              password: item.password
            })
            imported++
          }
          return { imported, skipped }
        }
      ),
      generatePassword: vi.fn(() => 'Gen!Pass1234abcdEFGH')
    }
  } as unknown as Electron.Session

  return { ses, entries, isEnabled: () => enabled }
}

function createMockGuest(overrides: Partial<Electron.WebContents & Record<string, unknown>> = {}) {
  let destroyed = false
  const emitter = Object.assign(new EventEmitter(), {
    id: 55,
    isDestroyed: () => destroyed,
    getURL: () => 'https://app.example.com/login',
    getSecurityState: () => ({
      level: 'secure' as const,
      schemeIsCryptographic: true,
      certStatus: [],
      displayedMixedContent: false,
      ranMixedContent: false,
      maliciousContentStatus: 'none' as const
    }),
    fillSavedCredential: vi.fn(async () => ({ filled: true })),
    destroyNow: () => {
      destroyed = true
      emitter.emit('destroyed')
    },
    ...overrides
  })
  return emitter as unknown as Electron.WebContents &
    EventEmitter & {
      fillSavedCredential: ReturnType<typeof vi.fn>
      destroyNow: () => void
    }
}

describe('BrowserPasswordManager', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('enables native session.passwords on attach, emits zero-plaintext prompts/suggestions, and clears on navigation', async () => {
    const { ses, isEnabled } = createMockPasswordsSession()
    const onSavePrompt = vi.fn(() => true)
    const onSavePromptCleared = vi.fn()
    const onAutofillSuggestions = vi.fn(() => true)
    const onAutofillSuggestionsCleared = vi.fn()

    const manager = new BrowserPasswordManager()
    const detach = manager.attachSession(ses, {
      onSavePrompt,
      onSavePromptCleared,
      onAutofillSuggestions,
      onAutofillSuggestionsCleared
    })
    expect(isEnabled()).toBe(true)
    expect(manager.isSupported).toBe(true)

    const guest = createMockGuest()
    const untrack = manager.trackGuest(guest)

    // Save prompt emits zero plaintext and invokes native callbacks
    const accept = vi.fn()
    const reject = vi.fn()
    const neverForSite = vi.fn()
    guest.emit(
      'password-save-prompt',
      {},
      {
        promptId: 'prompt-1',
        origin: 'https://app.example.com',
        username: 'alice@example.com',
        isUpdate: false,
        accept,
        reject,
        neverForSite
      }
    )
    expect(onSavePrompt).toHaveBeenCalledWith(
      {
        promptId: 'prompt-1',
        webviewId: 55,
        origin: 'https://app.example.com',
        username: 'alice@example.com',
        isUpdate: false
      },
      guest
    )
    expect(manager.respondToSavePrompt('prompt-1', 'never')).toBe(true)
    expect(neverForSite).toHaveBeenCalledTimes(1)
    expect(onSavePromptCleared).toHaveBeenCalledWith({ promptId: 'prompt-1', webviewId: 55 })

    // Autofill suggestion selection and navigation clear
    const select = vi.fn()
    const dismiss = vi.fn()
    guest.emit(
      'autofill-suggestions',
      {},
      {
        requestId: 'req-1',
        frameId: 1,
        processId: 77,
        origin: 'https://app.example.com',
        bounds: { x: 100, y: 200, width: 240, height: 32 },
        kind: 'password',
        items: [{ id: 'item-1', label: 'alice@example.com', sublabel: 'app.example.com', credentialId: 'cred-1' }],
        select,
        dismiss
      }
    )
    expect(onAutofillSuggestions).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'req-1', frameId: 1, processId: 77 }),
      guest
    )
    expect(manager.respondToAutofillSuggestion('req-1', 'select', 'item-1')).toBe(true)
    expect(select).toHaveBeenCalledWith('item-1')
    expect(onAutofillSuggestionsCleared).toHaveBeenCalledWith({ requestId: 'req-1', webviewId: 55 })

    const dismiss2 = vi.fn()
    guest.emit(
      'autofill-suggestions',
      {},
      {
        requestId: 'req-2',
        frameId: 1,
        origin: 'https://app.example.com',
        bounds: { x: 10, y: 20, width: 180, height: 28 },
        kind: 'username',
        items: [{ id: 'item-2', label: 'alice@example.com', credentialId: 'cred-1' }],
        select: vi.fn(),
        dismiss: dismiss2
      }
    )
    guest.emit('did-start-navigation', {}, 'https://other.example.com', false, true)
    expect(dismiss2).toHaveBeenCalledTimes(1)
    expect(onAutofillSuggestionsCleared).toHaveBeenCalledWith({ requestId: 'req-2', webviewId: 55 })

    // Blur dismisses active autofill suggestions as well (#9).
    const dismiss3 = vi.fn()
    guest.emit(
      'autofill-suggestions',
      {},
      {
        requestId: 'req-3',
        frameId: 1,
        origin: 'https://app.example.com',
        bounds: { x: 10, y: 20, width: 180, height: 28 },
        kind: 'username',
        items: [{ id: 'item-3', label: 'alice@example.com', credentialId: 'cred-1' }],
        select: vi.fn(),
        dismiss: dismiss3
      }
    )
    guest.emit('blur')
    expect(dismiss3).toHaveBeenCalledTimes(1)
    expect(onAutofillSuggestionsCleared).toHaveBeenCalledWith({ requestId: 'req-3', webviewId: 55 })

    // Selecting autofill marks the guest as credential-populated until main-frame navigation clears it (P2).
    guest.emit(
      'autofill-suggestions',
      {},
      {
        requestId: 'req-4',
        frameId: 1,
        origin: 'https://app.example.com',
        bounds: { x: 10, y: 20, width: 180, height: 28 },
        kind: 'password',
        items: [{ id: 'item-4', label: 'alice@example.com', credentialId: 'cred-1' }],
        select: vi.fn(),
        dismiss: vi.fn()
      }
    )
    expect(manager.respondToAutofillSuggestion('req-4', 'select', 'item-4')).toBe(true)
    expect(manager.isGuestCredentialPopulated(guest)).toBe(true)
    guest.emit('did-start-navigation', {}, 'https://app.example.com/step2', true, true)
    expect(manager.isGuestCredentialPopulated(guest)).toBe(true)
    guest.emit('did-start-navigation', {}, 'https://other.example.com', false, true)
    expect(manager.isGuestCredentialPopulated(guest)).toBe(false)

    untrack()
    detach()
  })

  it('parses RFC-4180 CSV exports, counts invalid rows as failed, and skips duplicates via importEntries', async () => {
    const csv = [
      'name,url,username,password',
      '"GitHub, Inc.",https://github.com/login,octocat,"p@ss""word,1"',
      'InvalidEntry,not-a-url,bob,secret123',
      'GitHubDup,https://github.com/other,octocat,otherpass',
      'EmptyPass,https://gitlab.com/users/sign_in,alice,'
    ].join('\r\n')

    expect(parseRfc4180Csv(csv)[1]).toEqual(['GitHub, Inc.', 'https://github.com/login', 'octocat', 'p@ss"word,1'])

    const { ses } = createMockPasswordsSession()
    const manager = new BrowserPasswordManager()
    manager.attachSession(ses)

    const result = await manager.parseAndImportCsv(csv)
    expect(result).toEqual({
      cancelled: false,
      imported: 1,
      skipped: 1,
      failed: 2
    })
    const { credentials } = await manager.listSummaries()
    expect(credentials).toHaveLength(1)
    expect(credentials[0].origin).toBe('https://github.com')
    expect(credentials[0].displayName).toBe('GitHub, Inc.')
  })

  it('blocks fillSavedCredentialForAgent on insecure/warning/dangerous pages and allows secure HTTPS pages', async () => {
    const { ses } = createMockPasswordsSession()
    const manager = new BrowserPasswordManager()
    manager.attachSession(ses)

    const warningGuest = createMockGuest({
      getURL: () => 'http://127.0.0.1:8080/login',
      getSecurityState: () => ({
        level: 'warning',
        schemeIsCryptographic: false,
        certStatus: [],
        displayedMixedContent: false,
        ranMixedContent: false,
        maliciousContentStatus: 'none'
      })
    })
    expect(await manager.fillSavedCredentialForAgent(warningGuest, { credentialId: 'cred-1' })).toEqual({
      filled: false,
      reason: 'insecure_context'
    })
    expect(warningGuest.fillSavedCredential).not.toHaveBeenCalled()

    const secureGuest = createMockGuest()
    expect(
      await manager.fillSavedCredentialForAgent(secureGuest, { credentialId: 'cred-1', frameId: 2, submit: true })
    ).toEqual({ filled: true })
    expect(secureGuest.fillSavedCredential).toHaveBeenCalledWith({
      credentialId: 'cred-1',
      frameId: 2,
      submit: true
    })

    // OOPIF targeting combines processId + frameId into a [processId, frameId] tuple.
    expect(
      await manager.fillSavedCredentialForAgent(secureGuest, {
        credentialId: 'cred-1',
        frameId: 5,
        processId: 12,
        submit: false
      })
    ).toEqual({ filled: true })
    expect(secureGuest.fillSavedCredential).toHaveBeenLastCalledWith({
      credentialId: 'cred-1',
      frameId: [12, 5],
      submit: false
    })
  })

  it('respects Touch ID denial when revealing a secret', async () => {
    const { ses } = createMockPasswordsSession()
    const manager = new BrowserPasswordManager()
    manager.attachSession(ses)
    const saved = await manager.saveCredential({
      origin: 'https://github.com/login',
      username: 'alice',
      password: 'SecretValue!1'
    })

    const sysPrefs = systemPreferences as unknown as {
      canPromptTouchID?: () => boolean
      promptTouchID?: (reason: string) => Promise<void>
    }
    const origCanPrompt = sysPrefs.canPromptTouchID
    const origPrompt = sysPrefs.promptTouchID
    const promptMock = vi.fn().mockRejectedValueOnce(new Error('User cancelled')).mockResolvedValueOnce(undefined)
    sysPrefs.canPromptTouchID = () => true
    sysPrefs.promptTouchID = promptMock

    try {
      if (process.platform === 'darwin') {
        expect(await manager.revealSecret(saved.id, 'test reveal')).toEqual({ password: null, denied: true })
        expect(promptMock).toHaveBeenCalledTimes(1)
        expect(await manager.revealSecret(saved.id, 'test reveal')).toEqual({ password: 'SecretValue!1' })
      }
      sysPrefs.canPromptTouchID = () => false
      expect(await manager.revealSecret(saved.id, 'test reveal')).toEqual({
        password: null,
        denied: true,
        reauthUnavailable: true
      })
    } finally {
      sysPrefs.canPromptTouchID = origCanPrompt
      sysPrefs.promptTouchID = origPrompt
    }
  })

  it('marks guest credential-populated after fillSavedCredentialForAgent succeeds', async () => {
    const { ses } = createMockPasswordsSession()
    const manager = new BrowserPasswordManager()
    manager.attachSession(ses)
    const guest = createMockGuest()
    const untrack = manager.trackGuest(guest)

    expect(manager.isGuestCredentialPopulated(guest)).toBe(false)
    await expect(manager.fillSavedCredentialForAgent(guest, { credentialId: 'cred-1' })).resolves.toEqual({
      filled: true
    })
    expect(manager.isGuestCredentialPopulated(guest)).toBe(true)
    untrack()
    expect(manager.isGuestCredentialPopulated(guest)).toBe(false)
  })

  it('dismisses stale autofill suggestions after 150ms of typing without a fresh event', () => {
    vi.useFakeTimers()
    try {
      const { ses } = createMockPasswordsSession()
      const onAutofillSuggestions = vi.fn(() => true)
      const onAutofillSuggestionsCleared = vi.fn()
      const manager = new BrowserPasswordManager()
      const detach = manager.attachSession(ses, {
        onAutofillSuggestions,
        onAutofillSuggestionsCleared
      })
      const guest = createMockGuest()
      manager.trackGuest(guest)

      const dismissFirst = vi.fn()
      guest.emit(
        'autofill-suggestions',
        {},
        {
          requestId: 'req-stale-1',
          frameId: 1,
          origin: 'https://app.example.com',
          bounds: { x: 10, y: 20, width: 180, height: 28 },
          kind: 'username',
          items: [{ id: 'item-1', label: 'alice@example.com', credentialId: 'cred-1' }],
          select: vi.fn(),
          dismiss: dismissFirst
        }
      )

      // Navigation and modifier keys do not arm the stale-input dismissal timer.
      guest.emit('before-input-event', {}, { type: 'keyDown', key: 'ArrowDown' })
      guest.emit('before-input-event', {}, { type: 'keyDown', key: 'Shift' })
      vi.advanceTimersByTime(200)
      expect(dismissFirst).not.toHaveBeenCalled()

      // Typing followed within 150ms by fresh suggestions keeps the new popup open.
      guest.emit('before-input-event', {}, { type: 'keyDown', key: 'a' })
      vi.advanceTimersByTime(100)
      const dismissSecond = vi.fn()
      guest.emit(
        'autofill-suggestions',
        {},
        {
          requestId: 'req-stale-2',
          frameId: 1,
          origin: 'https://app.example.com',
          bounds: { x: 10, y: 20, width: 180, height: 28 },
          kind: 'username',
          items: [{ id: 'item-1', label: 'alice@example.com', credentialId: 'cred-1' }],
          select: vi.fn(),
          dismiss: dismissSecond
        }
      )
      expect(dismissFirst).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(100)
      expect(dismissSecond).not.toHaveBeenCalled()

      // Typing when no further autofill-suggestions arrives clears stale popup after 150ms.
      guest.emit('before-input-event', {}, { type: 'keyDown', key: 'z' })
      vi.advanceTimersByTime(149)
      expect(dismissSecond).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(dismissSecond).toHaveBeenCalledTimes(1)
      expect(onAutofillSuggestionsCleared).toHaveBeenCalledWith({ requestId: 'req-stale-2', webviewId: 55 })
      detach()
    } finally {
      vi.useRealTimers()
    }
  })
})
