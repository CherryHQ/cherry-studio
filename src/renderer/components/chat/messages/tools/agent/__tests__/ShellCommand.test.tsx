import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { SHELL_COMMAND_COLLAPSED_LINES, ShellCommand } from '../TerminalChrome'

vi.mock('react-i18next', async () => {
  const { default: messages } = await import('@renderer/i18n/locales/en-us.json')
  return {
    initReactI18next: { type: '3rdParty', init: vi.fn() },
    useTranslation: () => ({
      t: (key: string, params?: { count?: number }) => {
        if (typeof params?.count === 'number') {
          const pluralKey = `${key}_${params.count === 1 ? 'one' : 'other'}` as keyof typeof messages
          const template = messages[pluralKey] ?? messages[key as keyof typeof messages] ?? key
          return template.replace('{{count}}', String(params.count))
        }
        return messages[key as keyof typeof messages] ?? key
      }
    })
  }
})

describe('ShellCommand', () => {
  it('renders commands at or below the line threshold without a fold toggle, ignoring trailing newlines', () => {
    const command = Array.from({ length: SHELL_COMMAND_COLLAPSED_LINES }, (_, i) => `line-${i + 1}`).join('\n') + '\n'
    const { container } = render(<ShellCommand command={command} />)

    expect(container.querySelector('code')?.textContent).toBe(command)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('folds commands exceeding the line threshold and toggles between preview and full command', async () => {
    const user = userEvent.setup()
    const lines = Array.from({ length: SHELL_COMMAND_COLLAPSED_LINES + 4 }, (_, i) => `  step-${i + 1} \\`)
    const command = `${lines.join('\r\n')}\r\n`

    render(<ShellCommand command={command} />)

    const expandButton = screen.getByRole('button', { name: /Expand.*4 lines/ })
    expect(expandButton).toHaveAttribute('aria-expanded', 'false')

    const codeId = expandButton.getAttribute('aria-controls')
    expect(codeId).toBeTruthy()
    const code = document.getElementById(codeId!)
    expect(code?.textContent).toBe(lines.slice(0, SHELL_COMMAND_COLLAPSED_LINES).join('\n'))
    expect(code?.textContent).not.toContain('step-7')

    await user.click(expandButton)
    const collapseButton = screen.getByRole('button', { name: /Collapse/ })
    expect(collapseButton).toHaveAttribute('aria-expanded', 'true')
    expect(code?.textContent).toBe(command)

    await user.click(collapseButton)
    expect(screen.getByRole('button', { name: /Expand.*4 lines/ })).toHaveAttribute('aria-expanded', 'false')
    expect(code?.textContent).toBe(lines.slice(0, SHELL_COMMAND_COLLAPSED_LINES).join('\n'))
  })

  it('reports singular hidden line count when one line is folded', () => {
    const command = Array.from({ length: SHELL_COMMAND_COLLAPSED_LINES + 1 }, (_, i) => `line-${i + 1}`).join('\n')
    render(<ShellCommand command={command} />)

    expect(screen.getByRole('button', { name: /Expand.*1 line/ })).toBeVisible()
  })

  it('keeps long commands unfolded when maxLines is Infinity', () => {
    const command = Array.from({ length: SHELL_COMMAND_COLLAPSED_LINES + 10 }, (_, i) => `line-${i + 1}`).join('\n')
    const { container } = render(<ShellCommand command={command} maxLines={Infinity} />)

    expect(container.querySelector('code')?.textContent).toBe(command)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
