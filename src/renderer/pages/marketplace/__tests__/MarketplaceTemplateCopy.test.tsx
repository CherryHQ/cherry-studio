import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import zh from '@renderer/i18n/locales/zh-cn.json'
import { toast } from '@renderer/services/toast'
import type { MarketplaceTemplate } from '@renderer/types/marketplace'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('react-i18next', async (importOriginal) => importOriginal())
vi.mock('@renderer/components/resourceCatalog/dialogs/create', () => ({ ResourceCreateWizard: () => null }))
vi.mock('@renderer/hooks/resourceCatalog', () => ({
  useAgentMutations: () => ({ createAgent: vi.fn(), isCreatingAgent: false })
}))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openRoute: vi.fn() }))

import { MarketplaceTemplates } from '../MarketplaceTemplates'

const prompt = 'Write an IELTS Task 1 response.\n\n  Preserve every instruction. '.repeat(24) + '\nFinal instruction.\n'
const template: MarketplaceTemplate = {
  id: 'ielts',
  name: 'IELTS Writing Task 1',
  description: '',
  avatar: '✍️',
  prompt,
  groups: []
}

async function renderTemplate(language: string, description: string) {
  const i18n = createInstance()
  await i18n.init({
    lng: language,
    fallbackLng: 'en-US',
    keySeparator: false,
    resources: { 'en-US': { translation: en }, 'zh-CN': { translation: zh } }
  })
  render(
    <I18nextProvider i18n={i18n}>
      <MarketplaceTemplates
        items={[{ ...template, description }]}
        query=""
        loading={false}
        error={null}
        retry={vi.fn()}
        active
      />
    </I18nextProvider>
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Marketplace template copy labels', () => {
  it.each([
    ['en-US', '', 'Copy instructions', 'Copied'],
    ['zh-CN', ' \t\n', '复制指令', '已复制']
  ])(
    'names the instructions copy action in %s and copies the complete prompt',
    async (language, description, label, copied) => {
      const user = userEvent.setup()
      await renderTemplate(language, description)
      await user.click(screen.getByText(template.name))
      const dialog = within(screen.getByRole('dialog'))
      const copy = dialog.getByRole('button', { name: label })
      expect(copy).toHaveTextContent(label)
      await user.click(copy)
      expect(await navigator.clipboard.readText()).toBe(prompt)
      expect(dialog.getByRole('button', { name: copied })).toBeVisible()
      expect(toast.success).toHaveBeenCalledWith(language === 'en-US' ? 'Copied!' : '复制成功')
    }
  )

  it('names the card action and tooltip for the instructions it copies', async () => {
    const user = userEvent.setup()
    await renderTemplate('en-US', '')
    const copy = screen.getByRole('button', { name: 'Copy instructions: IELTS Writing Task 1' })
    expect(copy).toHaveAttribute('title', 'Copy instructions')
    await user.click(copy)
    expect(await navigator.clipboard.readText()).toBe(prompt)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps the description label and copies the original description when present', async () => {
    const user = userEvent.setup()
    const description = '  Summarize charts.\n  Keep this description.\n'
    await renderTemplate('en-US', description)
    await user.click(screen.getByText(template.name))
    const dialog = within(screen.getByRole('dialog'))
    await user.click(dialog.getByRole('button', { name: 'Copy description' }))
    expect(await navigator.clipboard.readText()).toBe(description)
    expect(dialog.getByRole('button', { name: 'Copied' })).toBeVisible()
  })
})
