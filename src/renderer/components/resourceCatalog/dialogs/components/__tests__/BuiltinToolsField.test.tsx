import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'

import { BuiltinToolsField, useAgentBuiltinToolsSummary } from '../BuiltinToolsField'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))

const INACTIVE = 'library.config.tools.inactive_badge'
const SEARCH = 'agent.tools.builtin.kb_search.label'
const MANAGE = 'agent.tools.builtin.kb_manage.label'
const SEARCH_ID = 'mcp__knowledge__kb_search'

function Harness({ initial = [], hasKnowledgeScope = false }: { initial?: string[]; hasKnowledgeScope?: boolean }) {
  const [disabledTools, setDisabledTools] = useState(initial)
  return (
    <>
      <BuiltinToolsField
        agentType="pi-durable"
        disabledTools={disabledTools}
        onDisabledToolsChange={setDisabledTools}
        hasKnowledgeScope={hasKnowledgeScope}
      />
      <output data-testid="disabled-tools">{disabledTools.join(',')}</output>
    </>
  )
}

describe('BuiltinToolsField', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('app.browser.agent_control.enabled', true)
    MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', false)
  })

  it('writes a Pi tool switched off into disabledTools, and removes it when switched back on', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    const read = screen.getByRole('switch', { name: 'agent.tools.builtin.read.label' })
    expect(read).toBeChecked()

    await user.click(read)
    expect(screen.getByTestId('disabled-tools')).toHaveTextContent('read')
    expect(read).not.toBeChecked()

    await user.click(read)
    expect(screen.getByTestId('disabled-tools').textContent).toBe('')
  })

  it('persists only the Search switch id when a Pi Durable agent has a knowledge binding', async () => {
    const user = userEvent.setup()
    render(<Harness hasKnowledgeScope />)

    const search = screen.getByRole('switch', { name: SEARCH })
    const manage = screen.getByRole('switch', { name: MANAGE })
    expect(search).toBeChecked()
    expect(manage).toBeChecked()

    await user.click(search)
    expect(screen.getByTestId('disabled-tools').textContent).toBe(SEARCH_ID)
    expect(search).not.toBeChecked()
    expect(manage).toBeChecked()

    await user.click(search)
    expect(screen.getByTestId('disabled-tools')).toBeEmptyDOMElement()
    expect(search).toBeChecked()
  })

  it('shows a saved Search restriction only while a knowledge base is bound', () => {
    const { rerender } = render(<Harness hasKnowledgeScope initial={[SEARCH_ID]} />)
    expect(screen.getByRole('switch', { name: SEARCH })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: MANAGE })).toBeChecked()

    rerender(<Harness initial={[SEARCH_ID]} />)
    expect(screen.queryByRole('switch', { name: SEARCH })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: MANAGE })).not.toBeInTheDocument()
  })

  it('recognizes a legacy disabled_tools alias and removes it when switched back on', async () => {
    const user = userEvent.setup()
    render(<Harness hasKnowledgeScope initial={['mcp__cherry-tools__kb_search']} />)

    const search = screen.getByRole('switch', { name: SEARCH })
    expect(search).not.toBeChecked()

    await user.click(search)
    expect(screen.getByTestId('disabled-tools')).toBeEmptyDOMElement()
    expect(search).toBeChecked()
  })

  it('opts browser control out of an Agent through disabledTools while the feature is on globally', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('switch', { name: 'settings.browser.control' }))

    expect(screen.getByTestId('disabled-tools')).toHaveTextContent(BROWSER_TOOL_GROUP)
  })

  it('marks computer use inactive and unswitchable while it is off globally', () => {
    render(<Harness />)

    const computerUse = screen.getByRole('switch', { name: 'settings.computerUse.control' })
    expect(computerUse).not.toBeChecked()
    expect(computerUse).toBeDisabled()
    expect(screen.getAllByText(INACTIVE)).toHaveLength(1)
  })

  it('includes group switches, global availability, and local runtime capability bounds in useAgentBuiltinToolsSummary', () => {
    MockUsePreferenceUtils.setPreferenceValue('app.browser.agent_control.enabled', true)
    const { result: baseline } = renderHook(() =>
      useAgentBuiltinToolsSummary('local', false, [], { presetId: 'codex' })
    )
    const { result: browserOff } = renderHook(() =>
      useAgentBuiltinToolsSummary('local', false, [BROWSER_TOOL_GROUP], { presetId: 'codex' })
    )
    expect(browserOff.current.total).toBe(baseline.current.total)
    expect(browserOff.current.enabled).toBe(baseline.current.enabled - 1)

    MockUsePreferenceUtils.setPreferenceValue('app.browser.agent_control.enabled', false)
    const { result: globalOff } = renderHook(() =>
      useAgentBuiltinToolsSummary('local', false, [], { presetId: 'codex' })
    )
    expect(globalOff.current.total).toBe(baseline.current.total)
    expect(globalOff.current.enabled).toBe(baseline.current.enabled - 1)

    MockUsePreferenceUtils.setPreferenceValue('app.browser.agent_control.enabled', true)
    const { result: customAcp } = renderHook(() =>
      useAgentBuiltinToolsSummary('local', false, [], { presetId: undefined })
    )
    expect(customAcp.current.total).toBe(baseline.current.total)
    expect(customAcp.current.enabled).toBe(baseline.current.enabled)

    const { result: openClaw } = renderHook(() =>
      useAgentBuiltinToolsSummary('local', true, [], { presetId: 'openclaw' })
    )
    expect(openClaw.current).toEqual({ enabled: 0, total: 0 })

    // Unified local agent built-in tools: every supportsSessionMcp local agent exposes the full
    // Cherry plugin catalog (browser + computer-use + workspace + schedules + files + web-search +
    // image-generation + gen-ui = 11 without KB, 13 with KB). Computer Use is off in beforeEach.
    const { result: agyNoKb } = renderHook(() =>
      useAgentBuiltinToolsSummary('local', false, [], { presetId: 'antigravity-acp' })
    )
    const { result: agyWithKb } = renderHook(() =>
      useAgentBuiltinToolsSummary('local', true, [], { presetId: 'antigravity-acp' })
    )
    expect(agyNoKb.current).toEqual({ enabled: 10, total: 11 })
    expect(agyWithKb.current).toEqual({ enabled: 12, total: 13 })

    MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', true)
    const { result: agyComputerOn } = renderHook(() =>
      useAgentBuiltinToolsSummary('local', true, [], { presetId: 'antigravity-acp' })
    )
    expect(agyComputerOn.current).toEqual({ enabled: 13, total: 13 })
  })
})
