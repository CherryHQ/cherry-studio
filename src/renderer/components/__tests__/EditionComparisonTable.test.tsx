import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import i18n from '@renderer/i18n/resolver'

import { EditionComparisonTable } from '../EditionComparisonTable'

describe('EditionComparisonTable', () => {
  it('compares both editions without leaving the flow', async () => {
    await i18n.changeLanguage('en-US')
    render(<EditionComparisonTable />)

    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'China edition' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Global edition' })).toBeInTheDocument()

    for (const row of [
      'Providers',
      'AI-generated content notices',
      'Mini apps',
      'Cherry Cloud',
      'Download and update',
      'Local data when switching'
    ]) {
      expect(screen.getByRole('rowheader', { name: row })).toBeInTheDocument()
    }

    // Preset seeding loads every registry provider without an edition
    // filter, so both editions expose the same catalog; reachability is a
    // network/region property, not an edition property.
    expect(
      screen.getAllByText(
        'Full provider catalog in both editions, including CherryIN; stored providers are preserved, and reachability depends on your network and region'
      )
    ).toHaveLength(2)
    // China visibility is the full catalog minus international Coze (replaced by
    // Coze China); listing does not guarantee network reachability.
    expect(
      screen.getByText(
        'Full mini-app catalog in the China region except international Coze, replaced by Coze (China); visibility does not guarantee mainland-China network access'
      )
    ).toBeInTheDocument()
    // In-place assurance must not hide the portable next-to-executable data path.
    expect(
      screen.getAllByText(
        'In-place install keeps chats, settings, and backups on this device; portable builds keep data next to the executable, so a different folder starts a fresh profile'
      )
    ).toHaveLength(2)
  })
})
