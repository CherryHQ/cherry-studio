import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import MarkdownExportSettings from '../MarkdownExportSettings'

describe('MarkdownExportSettings', () => {
  beforeEach(() => MockUsePreferenceUtils.resetMocks())
  afterEach(cleanup)

  it('keeps the saved citation format when citation export is turned off and back on', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('data.export.markdown.exclude_citations', false)
    MockUsePreferenceUtils.setPreferenceValue('data.export.markdown.standardize_citations', true)
    const { rerender } = render(<MarkdownExportSettings />)
    const exclude = screen.getByRole('switch', { name: t('settings.data.markdown_export.exclude_citations.title') })
    const format = screen.getByRole('switch', { name: t('settings.data.markdown_export.standardize_citations.title') })

    await user.click(exclude)
    rerender(<MarkdownExportSettings />)
    expect(format).toBeDisabled()
    expect(format).toBeChecked()

    await user.click(exclude)
    rerender(<MarkdownExportSettings />)
    expect(format).toBeEnabled()
    expect(format).toBeChecked()
  })

  it('keeps the clear action visible and disabled after clearing the export path', async () => {
    const user = userEvent.setup()
    const pathKey = 'data.export.markdown.path'
    MockUsePreferenceUtils.setPreferenceValue(pathKey, '/example/exports')
    const { rerender } = render(<MarkdownExportSettings />)
    const clear = screen.getByRole('button', { name: t('common.clear') })
    const path = screen.getByRole('textbox', { name: t('settings.data.markdown_export.path') })
    expect(path).toHaveValue('/example/exports')

    await user.click(clear)
    rerender(<MarkdownExportSettings />)
    expect(path).toHaveValue('')
    expect(clear).toBeDisabled()
  })
})
