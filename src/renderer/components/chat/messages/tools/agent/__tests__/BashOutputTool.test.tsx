import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AgentToolsType } from '../../shared/agentToolTypes'
import { AgentToolCallCard } from '../AgentToolCallCard'

// The app language the mocked i18next instance reports, independent of the runner's system locale.
const { i18nMock } = vi.hoisted(() => ({ i18nMock: { language: 'en-US' } }))

vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('react-i18next', async () => {
  const { default: messages } = await import('@renderer/i18n/locales/en-us.json')
  return {
    initReactI18next: { type: '3rdParty', init: vi.fn() },
    useTranslation: () => ({ t: (key: keyof typeof messages) => messages[key] ?? key, i18n: i18nMock })
  }
})

const timestamp = '2025-01-21T17:23:45Z'
const streams = '<stdout>ok</stdout><stderr>boom</stderr>'
const localizedTimestamp = (language: string) => new Date(timestamp).toLocaleString(language)

beforeEach(() => {
  i18nMock.language = 'en-US'
})

async function expandOutput(output: string, canonical = false) {
  const user = userEvent.setup()
  render(
    <AgentToolCallCard
      toolName={AgentToolsType.BashOutput}
      status="done"
      input={{ bash_id: 'bash_1' }}
      output={canonical ? undefined : output}
      canonicalTool={canonical ? { kind: 'shell_output', bashId: 'bash_1', output } : undefined}
    />
  )
  await user.click(screen.getByRole('button'))
  return screen.getByTestId('collapse-content-BashOutput')
}

describe('BashOutput history', () => {
  it('shows the localized timestamp with the exit code and both streams on a canonical call', async () => {
    const body = await expandOutput(
      `<status>completed</status><exit_code>7</exit_code>${streams}<timestamp>${timestamp}</timestamp>`,
      true
    )
    expect(screen.getByText('Exit Code: 7')).toBeVisible()
    const time = within(body).getByText(localizedTimestamp('en-US'))
    expect(time).toBeVisible()
    expect(time).toHaveAttribute('datetime', timestamp)
    await waitFor(() => expect(body).toHaveTextContent('ok'))
    expect(body).toHaveTextContent('boom')
  })

  it('keeps a failed status alongside a nonzero exit code without stream text', async () => {
    const body = await expandOutput(
      `<status>failed</status><exit_code>7</exit_code><timestamp>${timestamp}</timestamp>`
    )
    expect(screen.getByText('Failed')).toBeVisible()
    expect(screen.getByText('Exit Code: 7')).toBeVisible()
    expect(within(body).getByText(localizedTimestamp('en-US'))).toBeVisible()
  })

  it.each(['fr-FR', 'zh-CN'])('formats the timestamp with the %s app language', async (language) => {
    i18nMock.language = language
    const body = await expandOutput(`<status>completed</status>${streams}<timestamp>${timestamp}</timestamp>`)
    const time = within(body).getByText(localizedTimestamp(language))
    expect(time).toBeVisible()
    // Same instant after time zone conversion: the raw ISO value stays machine-readable.
    expect(time).toHaveAttribute('datetime', timestamp)
    expect(time.textContent).not.toBe(localizedTimestamp('en-US'))
  })

  it.each(['<status>completed</status>', ''])('labels each stream separately with prefix "%s"', async (prefix) => {
    const body = await expandOutput(prefix + streams)
    const stdout = within(body).getByRole('region', { name: 'Standard Output' })
    const stderr = within(body).getByRole('region', { name: 'Standard Error' })
    expect(within(stdout).getByText('Standard Output')).toBeVisible()
    expect(within(stderr).getByText('Standard Error')).toBeVisible()
    await waitFor(() => expect(stdout).toHaveTextContent('ok'))
    await waitFor(() => expect(stderr).toHaveTextContent('boom'))
    expect(stdout).not.toHaveTextContent('boom')
    expect(stderr).not.toHaveTextContent('ok')
  })

  it('keeps running status and a single labeled stream without showing an invalid exit code', async () => {
    const body = await expandOutput('<status>running</status><exit_code>unknown</exit_code><stderr>warning</stderr>')
    expect(screen.getByText('Running')).toBeVisible()
    expect(screen.queryByText(/Exit Code/)).toBeNull()
    const stderr = within(body).getByRole('region', { name: 'Standard Error' })
    await waitFor(() => expect(stderr).toHaveTextContent('warning'))
    expect(within(body).queryByRole('region', { name: 'Standard Output' })).toBeNull()
  })

  it('shows tool errors as an alert with failed status', async () => {
    const error = 'No shell found with ID: bash_1'
    const body = await expandOutput(`<tool_use_error>${error}</tool_use_error>`)
    expect(screen.getByText('Failed')).toBeVisible()
    expect(within(body).getByRole('alert')).toHaveTextContent(error)
  })

  it.each([
    'plain line 1\nplain line 2',
    '<stdout>unfinished & raw',
    '<stdout>example</stdout> is literal text',
    '<![CDATA[text outside the stream]]><stdout>inside</stdout>',
    '<stdout>inside</stdout><![CDATA[text outside the stream]]>'
  ])('preserves raw text %j', async (text) => {
    const body = await expandOutput(text)
    await waitFor(() => expect(body.textContent).toBe(text))
    expect(within(body).queryByRole('region')).toBeNull()
    expect(body.querySelector('time')).toBeNull()
  })

  it('keeps CDATA inside a stream structured and ignores whitespace-only CDATA beside it', async () => {
    const body = await expandOutput('<![CDATA[ \n ]]><stdout><![CDATA[output <with> & symbols]]></stdout>')
    const stdout = within(body).getByRole('region', { name: 'Standard Output' })
    await waitFor(() => expect(stdout).toHaveTextContent('output <with> & symbols'))
  })

  it('keeps an invalid timestamp readable even when it is the only field', async () => {
    const body = await expandOutput('<timestamp>not-a-date</timestamp>')
    expect(body.textContent).toBe('not-a-date')
    expect(within(body).getByText('not-a-date')).toBeVisible()
  })

  it('allows expansion of metadata alone and keeps exit code zero', async () => {
    const body = await expandOutput(`<exit_code>0</exit_code><timestamp>${timestamp}</timestamp>`)
    expect(screen.getByText('Exit Code: 0')).toBeVisible()
    expect(within(body).getByText(localizedTimestamp('en-US'))).toBeVisible()
  })
})
