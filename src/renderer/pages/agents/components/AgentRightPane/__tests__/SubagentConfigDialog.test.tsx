import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { SubagentConfigDialog } from '../SubagentConfigDialog'

const mocks = vi.hoisted(() => ({
  agent: undefined as Record<string, unknown> | undefined,
  session: undefined as Record<string, unknown> | undefined,
  updateSession: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: () => ({ agent: mocks.agent })
}))
vi.mock('@renderer/hooks/agent/useSession', () => ({
  useSession: () => ({ session: mocks.session }),
  useUpdateSession: () => ({ updateSession: mocks.updateSession })
}))
vi.mock('@renderer/components/resourceCatalog/dialogs/components/SubagentDelegationSection', () => ({
  SubagentDelegationSection: ({
    value,
    onChange,
    excludeAgentId,
    primaryPresetId
  }: {
    value: unknown
    onChange: (next: unknown) => void
    excludeAgentId?: string
    primaryPresetId?: string
  }) => (
    <div data-testid="mock-subagent-section" data-exclude={excludeAgentId} data-preset={primaryPresetId}>
      <span>{JSON.stringify(value ?? null)}</span>
      <button
        type="button"
        onClick={() =>
          onChange({
            members: [
              {
                agentId: 'antigravity-id',
                localModel: { kind: 'native', modelId: 'gemini-4-neon' },
                reasoningEffort: 'high'
              }
            ],
            defaultAgentId: 'antigravity-id'
          })
        }>
        pick-subagent
      </button>
    </div>
  )
}))

describe('SubagentConfigDialog', () => {
  beforeEach(() => {
    mocks.agent = {
      id: 'opencode-id',
      type: 'local',
      name: 'OpenCode',
      localRuntime: { enabled: true, presetId: 'opencode' },
      configuration: {}
    }
    mocks.session = {
      id: 'session-1',
      agentId: 'opencode-id',
      name: 'Session 1',
      subagentDelegation: undefined
    }
    mocks.updateSession.mockReset()
  })

  it('edits subagent delegation at the session level and persists via updateSession', async () => {
    const onOpenChange = vi.fn()
    mocks.updateSession.mockResolvedValueOnce({ ...mocks.session, id: 'session-1' })

    render(<SubagentConfigDialog open onOpenChange={onOpenChange} sessionId="session-1" agentId="opencode-id" />)

    const section = screen.getByTestId('mock-subagent-section')
    expect(section).toHaveAttribute('data-exclude', 'opencode-id')
    expect(section).toHaveAttribute('data-preset', 'opencode')

    const saveBtn = screen.getByRole('button', { name: 'common.save' })
    expect(saveBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'pick-subagent' }))
    expect(saveBtn).toBeEnabled()

    fireEvent.click(saveBtn)
    await waitFor(() =>
      expect(mocks.updateSession).toHaveBeenCalledWith({
        id: 'session-1',
        subagentDelegation: {
          members: [
            {
              agentId: 'antigravity-id',
              localModel: { kind: 'native', modelId: 'gemini-4-neon' },
              reasoningEffort: 'high'
            }
          ],
          defaultAgentId: 'antigravity-id'
        }
      })
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
