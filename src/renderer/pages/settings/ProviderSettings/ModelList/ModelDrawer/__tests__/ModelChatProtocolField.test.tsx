import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { ModelChatProtocolField } from '../ModelChatProtocolField'

vi.mock(import('@cherrystudio/ui'), async (importOriginal) => ({
  ...(await importOriginal()),
  ...(await import('@cherrystudio/ui/components/primitives/label')),
  ...(await import('@cherrystudio/ui/components/primitives/select'))
}))

vi.mock('react-i18next', async () => {
  const { default: locale } = await import('@renderer/i18n/locales/en-us.json')
  return {
    useTranslation: () => ({
      t: (key: string) => (locale as Record<string, string>)[key] ?? key
    })
  }
})

const BROWSER_METHODS = ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture', 'scrollIntoView'] as const
const originalBrowserMethods = BROWSER_METHODS.map((name) =>
  Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)
)

beforeAll(() => {
  for (const name of BROWSER_METHODS) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      value: name === 'hasPointerCapture' ? () => false : () => {}
    })
  }
})

afterAll(() => {
  BROWSER_METHODS.forEach((name, index) => {
    const original = originalBrowserMethods[index]
    if (original) Object.defineProperty(HTMLElement.prototype, name, original)
    else Reflect.deleteProperty(HTMLElement.prototype, name)
  })
})

describe('ModelChatProtocolField', () => {
  it('defaults to Default when unset, exposes the combobox by its visible label, and supports selecting or clearing a preferred endpoint', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()

    const { rerender } = render(
      <ModelChatProtocolField
        value={undefined}
        options={[
          ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          ENDPOINT_TYPE.OPENAI_RESPONSES,
          ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        ]}
        onChange={onChange}
      />
    )

    const combobox = screen.getByRole('combobox', { name: 'Preferred Endpoint Type' })
    expect(combobox).toHaveTextContent('Default')

    await user.click(combobox)
    await user.click(screen.getByRole('option', { name: 'OpenAI Responses' }))
    expect(onChange).toHaveBeenCalledWith(ENDPOINT_TYPE.OPENAI_RESPONSES)

    rerender(
      <ModelChatProtocolField
        value={ENDPOINT_TYPE.OPENAI_RESPONSES}
        options={[
          ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          ENDPOINT_TYPE.OPENAI_RESPONSES,
          ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        ]}
        onChange={onChange}
      />
    )
    expect(combobox).toHaveTextContent('OpenAI Responses')

    await user.click(combobox)
    await user.click(screen.getByRole('option', { name: 'Default' }))
    expect(onChange).toHaveBeenCalledWith(undefined)
  })
})
