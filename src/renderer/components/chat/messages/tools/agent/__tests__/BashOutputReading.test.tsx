import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { MessagePartsScopeProvider, ToolPartScopeProvider } from '../../../blocks/MessagePartsContext'
import { AgentToolsType } from '../../shared/agentToolTypes'
import { AgentToolCallCard } from '../AgentToolCallCard'

vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('react-i18next', async () => {
  const { default: messages } = await import('@renderer/i18n/locales/en-us.json')
  return {
    initReactI18next: { type: '3rdParty', init: vi.fn() },
    useTranslation: () => ({ t: (key: keyof typeof messages) => messages[key] ?? key, i18n: { language: 'en-US' } })
  }
})

const lines = (prefix: string) => Array.from({ length: 50 }, (_, i) => `${prefix} line ${i + 1}`).join('\n')
const output = `<stdout>${lines('out')}</stdout><stderr>${lines('err')}</stderr>`
const part: CherryMessagePart = {
  type: 'tool-BashOutput',
  toolCallId: 'output-call',
  state: 'output-available',
  input: { bash_id: 'bash_1' },
  output
}

function History({ messageId = 'message' }: { messageId?: string }) {
  return (
    <MessagePartsScopeProvider messageId={messageId} parts={[part]}>
      <ToolPartScopeProvider messageId={messageId} part={part}>
        <AgentToolCallCard
          toolName={AgentToolsType.BashOutput}
          toolCallId="output-call"
          status="done"
          input={{ bash_id: 'bash_1' }}
          output={output}
        />
      </ToolPartScopeProvider>
    </MessagePartsScopeProvider>
  )
}

async function viewport(name: string) {
  const region = await screen.findByRole('region', { name })
  await waitFor(() => expect(region).toHaveTextContent('line 50'))
  return region.querySelector<HTMLDivElement>('[data-stream-text] > div')!
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
})
afterEach(() => vi.restoreAllMocks())

describe('BashOutput reading', () => {
  it('restores each stream independently after collapse and resets for another message', async () => {
    const user = userEvent.setup()
    const view = render(<History />)
    const toggle = screen.getByRole('button')
    await user.click(toggle)
    const stdout = await viewport('Standard Output')
    const stderr = await viewport('Standard Error')
    act(() => {
      stdout.scrollTop = 355
      stderr.scrollTop = 175
    })
    await user.click(toggle)
    expect(screen.queryByRole('region', { name: 'Standard Output' })).toBeNull()
    await user.click(toggle)
    expect((await viewport('Standard Output')).scrollTop).toBe(355)
    expect((await viewport('Standard Error')).scrollTop).toBe(175)
    view.rerender(<History key="another-message" messageId="another-message" />)
    await user.click(screen.getByRole('button'))
    expect((await viewport('Standard Output')).scrollTop).toBe(0)
    expect((await viewport('Standard Error')).scrollTop).toBe(0)
  })
  it('keeps the existing single-stream Bash reading position', async () => {
    const user = userEvent.setup()
    const bashPart: CherryMessagePart = {
      type: 'tool-Bash',
      toolCallId: 'bash-call',
      state: 'output-available',
      input: { command: 'print logs' },
      output: lines('bash')
    }
    render(
      <MessagePartsScopeProvider messageId="message" parts={[bashPart]}>
        <ToolPartScopeProvider messageId="message" part={bashPart}>
          <AgentToolCallCard
            toolName={AgentToolsType.Bash}
            toolCallId="bash-call"
            status="done"
            input={{ command: 'print logs' }}
            output={lines('bash')}
          />
        </ToolPartScopeProvider>
      </MessagePartsScopeProvider>
    )
    const toggle = screen.getByRole('button')
    await user.click(toggle)
    const body = screen.getByTestId('collapse-content-Bash')
    await waitFor(() => expect(body).toHaveTextContent('bash line 50'))
    const terminal = body.querySelector<HTMLDivElement>('[data-stream-text] > div')!
    act(() => {
      terminal.scrollTop = 240
    })
    await user.click(toggle)
    await user.click(toggle)
    await waitFor(() => expect(screen.getByTestId('collapse-content-Bash')).toHaveTextContent('bash line 50'))
    expect(
      screen.getByTestId('collapse-content-Bash').querySelector<HTMLDivElement>('[data-stream-text] > div')!.scrollTop
    ).toBe(240)
  })
})
