import '@testing-library/jest-dom/vitest'
import { act, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { installCacheApiMock } from '@data/hooks/__tests__/testUtils'
import { localLlmProgressKey } from '@shared/data/presets/localLlm'

import AgentSessionLocalModelStatus from '../AgentSessionLocalModelStatus'

vi.unmock('@data/CacheService')
vi.unmock('@data/hooks/useCache')
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { percent: number }) => (params ? 'Processing input ' + params.percent + '%' : key)
  })
}))

it('shows only the current session’s local input progress until the first token', () => {
  installCacheApiMock(vi.fn())
  const key = localLlmProgressKey('s1')
  cacheService.setShared(key, { requestId: 'turn' })
  const status = (sessionId: string) => <AgentSessionLocalModelStatus sessionId={sessionId} fallback="Thinking" />
  const { rerender } = render(status('s2'))
  expect(screen.getByText('Thinking')).toBeVisible()
  rerender(status('s1'))
  expect(screen.getByText('agent.session.local_model.preparing')).toBeVisible()
  for (const percent of [0, 63, 100]) {
    act(() => {
      cacheService.setShared(key, { requestId: 'turn', percent })
    })
    expect(screen.getByText('Processing input ' + percent + '%')).toBeVisible()
  }
  act(() => {
    cacheService.deleteShared(key)
  })
  expect(screen.getByText('Thinking')).toBeVisible()
})
