import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

import { SkillSourceBadge } from '../SkillSourceBadge'

describe('SkillSourceBadge', () => {
  it('renders only the localized marketplace category label without registry hostnames', () => {
    render(<SkillSourceBadge source="marketplace" sourceUrl="https://skills.sh/owner/repo/writer" />)

    expect(screen.getByText('settings.skills.source.marketplace')).toBeInTheDocument()
  })

  it('does not guess a registry from a repository-root legacy URL', () => {
    render(<SkillSourceBadge source="marketplace" sourceUrl="https://github.com/owner/repo" />)

    expect(screen.getByText('settings.skills.source.marketplace')).toBeInTheDocument()
  })

  it('renders localized plugin source badge', () => {
    render(<SkillSourceBadge source="plugin" />)

    expect(screen.getByText('settings.skills.source.plugin')).toBeInTheDocument()
  })
})
