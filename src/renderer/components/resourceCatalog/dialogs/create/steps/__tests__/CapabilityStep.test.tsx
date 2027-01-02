import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useForm } from 'react-hook-form'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { InstalledSkill } from '@shared/types/skill'

import type { ResourceCreateWizardFormValues } from '../../types'
import { CapabilityStep } from '../CapabilityStep'

const { importSkillDialogState, installedSkillsState, marketplaceDialogState, systemSkillDialogState } = vi.hoisted(
  () => ({
    importSkillDialogState: {
      current: null as null | {
        open: boolean
        onOpenChange: (open: boolean) => void
      }
    },
    marketplaceDialogState: {
      current: null as null | {
        open: boolean
        onOpenChange: (open: boolean) => void
      }
    },
    installedSkillsState: {
      skills: [
        { id: 'skill-a', name: 'Alpha Skill', source: 'local', isGlobalEnabled: true },
        { id: 'skill-b', name: 'Beta Skill', source: 'local', isGlobalEnabled: true },
        { id: 'skill-builtin', name: 'Builtin Skill', source: 'builtin', isGlobalEnabled: true }
      ] as InstalledSkill[]
    },
    systemSkillDialogState: {
      current: null as null | {
        open: boolean
        onOpenChange: (open: boolean) => void
        mode: 'manage' | 'agent-create'
        onEnabled?: (skillId: string) => void
        selectedSkillIds?: readonly string[]
      }
    }
  })
)

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/hooks/useSkills', () => ({
  useReconcileSkillsOnOpen: vi.fn(),
  useInstalledSkills: () => ({
    skills: installedSkillsState.skills,
    loading: false
  })
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/skill/ImportSkillDialog', () => ({
  ImportSkillDialog: (props: { open: boolean; onOpenChange: (open: boolean) => void }) => {
    importSkillDialogState.current = props
    return props.open ? <div>Skill import dialog</div> : null
  }
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/skill/SkillMarketplaceDialog', () => ({
  SkillMarketplaceDialog: (props: { open: boolean; onOpenChange: (open: boolean) => void }) => {
    marketplaceDialogState.current = props
    return props.open ? <div>Skill marketplace dialog</div> : null
  }
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/skill/SystemSkillDialog', () => ({
  SystemSkillDialog: (props: {
    open: boolean
    onOpenChange: (open: boolean) => void
    mode: 'manage' | 'agent-create'
    onEnabled?: (skillId: string) => void
    selectedSkillIds?: readonly string[]
  }) => {
    systemSkillDialogState.current = props
    return props.open ? <div>System skill dialog</div> : null
  }
}))

function CapabilityStepHarness() {
  const form = useForm<ResourceCreateWizardFormValues>({
    defaultValues: {
      avatar: '🤖',
      name: '',
      description: '',
      agentType: 'claude-code',
      permissionMode: 'default',
      modelId: null,
      prompt: '',
      knowledgeBaseIds: [],
      skillIds: []
    }
  })

  return (
    <>
      <CapabilityStep form={form} portalContainer={null} />
      <output data-testid="skill-ids">{form.watch('skillIds').join(',')}</output>
    </>
  )
}

describe('CapabilityStep', () => {
  beforeEach(() => {
    installedSkillsState.skills = [
      { id: 'skill-a', name: 'Alpha Skill', source: 'local', isGlobalEnabled: true },
      { id: 'skill-b', name: 'Beta Skill', source: 'local', isGlobalEnabled: true },
      { id: 'skill-builtin', name: 'Builtin Skill', source: 'builtin', isGlobalEnabled: true }
    ] as InstalledSkill[]
    importSkillDialogState.current = null
    marketplaceDialogState.current = null
    systemSkillDialogState.current = null
  })

  it('writes selected skills from their switches', async () => {
    const user = userEvent.setup()
    render(<CapabilityStepHarness />)

    await user.click(screen.getByRole('switch', { name: 'Alpha Skill' }))
    expect(screen.getByTestId('skill-ids')).toHaveTextContent('skill-a')

    await user.click(screen.getByRole('switch', { name: 'Beta Skill' }))
    expect(screen.getByTestId('skill-ids')).toHaveTextContent('skill-a,skill-b')

    await user.click(screen.getByRole('switch', { name: 'Alpha Skill' }))
    expect(screen.getByTestId('skill-ids')).toHaveTextContent('skill-b')
  })

  it('shows builtin skills pre-checked and locked, and never adds them to skillIds', async () => {
    const user = userEvent.setup()
    render(<CapabilityStepHarness />)

    const builtinCheckbox = screen.getByRole('switch', { name: 'Builtin Skill' })
    expect(builtinCheckbox).toBeChecked()
    expect(builtinCheckbox).toBeDisabled()

    await user.click(builtinCheckbox)
    expect(builtinCheckbox).toBeChecked()
    expect(screen.getByTestId('skill-ids').textContent).toBe('')

    await user.click(screen.getByRole('switch', { name: 'Alpha Skill' }))
    expect(screen.getByTestId('skill-ids').textContent).toBe('skill-a')
  })

  it('selects and clears every configurable skill without adding builtin skills to skillIds', async () => {
    const user = userEvent.setup()
    render(<CapabilityStepHarness />)

    const selectAllSwitch = screen.getByRole('switch', {
      name: 'library.config.agent.section.tools.skills_enable_all'
    })
    const alphaSkill = screen.getByRole('switch', { name: 'Alpha Skill' })
    const betaSkill = screen.getByRole('switch', { name: 'Beta Skill' })
    const builtinSkill = screen.getByRole('switch', { name: 'Builtin Skill' })

    await user.click(selectAllSwitch)
    expect(screen.getByTestId('skill-ids')).toHaveTextContent('skill-a,skill-b')
    expect(alphaSkill).toBeChecked()
    expect(betaSkill).toBeChecked()
    expect(builtinSkill).toBeChecked()

    await user.click(selectAllSwitch)
    expect(screen.getByTestId('skill-ids').textContent).toBe('')
    expect(alphaSkill).not.toBeChecked()
    expect(betaSkill).not.toBeChecked()
    expect(builtinSkill).toBeChecked()
  })

  it('enables an imported system skill for the new agent selection', async () => {
    const user = userEvent.setup()
    render(<CapabilityStepHarness />)

    await user.click(screen.getByRole('button', { name: 'library.skill_add.add' }))
    await user.click(screen.getByRole('button', { name: 'library.skill_add.system_search' }))
    expect(systemSkillDialogState.current?.open).toBe(true)
    expect(systemSkillDialogState.current?.mode).toBe('agent-create')

    act(() => systemSkillDialogState.current?.onEnabled?.('system-skill-id'))
    expect(screen.getByTestId('skill-ids')).toHaveTextContent('system-skill-id')
    expect(systemSkillDialogState.current?.selectedSkillIds).toEqual(['system-skill-id'])
  })

  it('exposes cherry-computer and cherry-browser on supportsSessionMcp local Agents and honors disabledTools', () => {
    installedSkillsState.skills = [
      {
        id: 'skill-computer',
        name: 'Computer Skill',
        folderName: 'cherry-computer',
        source: 'builtin',
        isGlobalEnabled: true
      },
      {
        id: 'skill-browser',
        name: 'Browser Skill',
        folderName: 'cherry-browser',
        source: 'builtin',
        isGlobalEnabled: true
      },
      {
        id: 'skill-schedules',
        name: 'Schedules Skill',
        folderName: 'cherry-schedules',
        source: 'builtin',
        isGlobalEnabled: true
      },
      { id: 'skill-a', name: 'Alpha Skill', source: 'local', isGlobalEnabled: true }
    ] as InstalledSkill[]

    function LocalCapabilityHarness({
      disabledTools = [],
      localPresetId = 'codex'
    }: {
      disabledTools?: string[]
      localPresetId?: string
    }) {
      const form = useForm<ResourceCreateWizardFormValues>({
        defaultValues: {
          avatar: '🤖',
          name: '',
          description: '',
          agentType: 'local',
          localPresetId,
          disabledTools,
          permissionMode: 'default',
          modelId: null,
          prompt: '',
          knowledgeBaseIds: [],
          skillIds: []
        }
      })
      return <CapabilityStep form={form} portalContainer={null} />
    }

    const { rerender } = render(<LocalCapabilityHarness key="enabled" disabledTools={[]} />)
    expect(screen.getByRole('switch', { name: 'Computer Skill' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Browser Skill' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Schedules Skill' })).toBeInTheDocument()

    rerender(<LocalCapabilityHarness key="disabled" disabledTools={['mcp__browser', 'mcp__computer']} />)
    expect(screen.queryByRole('switch', { name: 'Browser Skill' })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Computer Skill' })).not.toBeInTheDocument()

    rerender(<LocalCapabilityHarness key="openclaw" localPresetId="openclaw" disabledTools={[]} />)
    expect(screen.queryByRole('switch', { name: 'Browser Skill' })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Computer Skill' })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Schedules Skill' })).not.toBeInTheDocument()
  })
})
