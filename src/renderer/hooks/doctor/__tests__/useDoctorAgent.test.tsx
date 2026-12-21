import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'

import { useDoctorAgent } from '../useDoctorAgent'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))

const catalogs = import.meta.glob<Record<string, string>>('../../../i18n/locales/*.json', {
  eager: true,
  import: 'default'
})
const disabledKey = 'settings.doctor.agent.messages.plugin_disabled'

describe('useDoctorAgent', () => {
  it('shows plugin guidance when disabled but no error on a successful retry', async () => {
    request.mockResolvedValueOnce({ status: 'disabled' }).mockResolvedValueOnce({ status: 'started', runId: 'run-1' })
    const { result } = renderHook(() => useDoctorAgent({ scope: 'global', reportRunId: 'report-1' }))

    await act(() => result.current.start('openai::gpt-4o-mini'))
    expect(toast.error).toHaveBeenCalledWith(i18n.t(disabledKey))

    vi.mocked(toast.error).mockClear()
    request.mockClear()
    await act(() => result.current.start('openai::gpt-4o-mini'))
    expect(request).toHaveBeenCalledWith(
      'diagnostics.doctor.agent.start',
      expect.objectContaining({ modelId: 'openai::gpt-4o-mini' })
    )
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each(Object.entries(catalogs))('names the available plugin in %s', (_, catalog) => {
    expect(catalog[disabledKey]).toContain('App & Diagnostics')
    expect(catalog[disabledKey]).not.toContain('Cherry Doctor')
  })
})
