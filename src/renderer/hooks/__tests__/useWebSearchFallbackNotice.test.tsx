import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

vi.mock('@renderer/services/toast', (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui', async () => import('@cherrystudio/ui/components/primitives/toast'))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      (enUS[key as keyof typeof enUS] ?? key).replace(/{{(\w+)}}/g, (_, name: string) => values?.[name] ?? '')
  })
}))

import ToastHost from '@renderer/components/ToastHost'
import { toast } from '@renderer/services/toast'

import { useWebSearchFallbackNotice } from '../useWebSearchFallbackNotice'

function Notice() {
  useWebSearchFallbackNotice()
  return <ToastHost />
}

afterEach(() => {
  toast.closeAll()
  vi.restoreAllMocks()
})

describe('web search fallback notice', () => {
  it('shows each fallback once per window session, even across searches minutes apart', async () => {
    const listeners = new Set<(payload: unknown) => void>()
    vi.spyOn(window.api.ipcApi, 'on').mockImplementation((_event, callback) => {
      listeners.add(callback)
      return () => {
        listeners.delete(callback)
      }
    })
    let now = 1000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const view = render(<Notice />)
    const emit = (payload: unknown) => act(() => listeners.forEach((listener) => listener(payload)))
    const payload = { primaryProviderId: 'jina', fallbackProviderId: 'fetch', capability: 'fetchUrls' }
    emit(payload)
    emit(payload)
    expect(await screen.findAllByText(/Jina.*Fetch/i)).toHaveLength(1)
    now += 120_000
    emit({ ...payload, query: 'secret query', url: 'https://secret.example' })
    expect(screen.getAllByText(/Jina.*Fetch/i)).toHaveLength(1)
    emit({ ...payload, primaryProviderId: 'deepseek' })
    expect(await screen.findByText(/DeepSeek.*Fetch/i)).toBeTruthy()
    emit({ ...payload, fallbackProviderId: 'exa-mcp' })
    expect(await screen.findByText(/Jina.*ExaMCP/i)).toBeTruthy()
    emit({ ...payload, capability: 'searchKeywords', query: 'secret query', url: 'https://secret.example' })
    const notices = await screen.findAllByText(/Jina.*Fetch/i)
    expect(notices).toHaveLength(2)
    expect(notices[1].textContent).toBe(notices[0].textContent)
    view.unmount()
    expect(listeners.size).toBe(0)
  })
})
