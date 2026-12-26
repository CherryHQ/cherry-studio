import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import type { KnowledgeAddItemConflict } from '@shared/data/types/knowledge'

import KnowledgeAddConflictDialog from '../addKnowledgeItemDialog/KnowledgeAddConflictDialog'

const showDialog = async (origins: KnowledgeAddItemConflict['origin'][]) => {
  const i18n = i18next.createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const onResolve = vi.fn()
  const onCancel = vi.fn()
  render(
    <I18nextProvider i18n={i18n}>
      <KnowledgeAddConflictDialog
        open
        conflicts={origins.map((origin, index) => ({ type: 'file', title: `report-${index}.txt`, origin }))}
        pendingResolution={null}
        onResolve={onResolve}
        onCancel={onCancel}
      />
    </I18nextProvider>
  )
  return { onResolve, onCancel }
}

describe('knowledge add conflict explanation', () => {
  it('explains that an empty-library batch keeps only the last same-name input on Replace', async () => {
    const { onResolve } = await showDialog(['batch'])
    expect(screen.getByRole('heading', { name: 'Same-name sources' })).toBeVisible()
    expect(screen.getByText(/The selected batch contains sources with the same name/)).toBeVisible()
    expect(screen.getByText(/Replace keeps only the last source for each repeated name in this batch/)).toBeVisible()
    expect(screen.queryByText(/same name as existing items/)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Replace' }))
    expect(onResolve).toHaveBeenCalledWith('replace')
  })

  it.each([['both'], ['existing', 'batch']] as const)('explains mixed conflicts: %s', async (...origins) => {
    await showDialog([...origins])
    expect(screen.getByText(/Names conflict with existing sources and repeat within the selected batch/)).toBeVisible()
    expect(screen.getByText(/Earlier same-name inputs will not be imported/)).toBeVisible()
  })

  it('preserves the existing-source explanation and Keep All action', async () => {
    const { onResolve } = await showDialog(['existing'])
    expect(screen.getByText(/same name as existing items/)).toBeVisible()
    expect(screen.queryByText(/Earlier same-name inputs/)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Keep All' }))
    expect(onResolve).toHaveBeenCalledWith('rename')
  })
})
