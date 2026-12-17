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

    expect(
      screen.getByText('Providers reachable from mainland China, including CherryIN; stored providers are preserved')
    ).toBeInTheDocument()
    expect(
      screen.getByText('Full provider catalog; reachability varies by network, stored providers are preserved')
    ).toBeInTheDocument()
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
