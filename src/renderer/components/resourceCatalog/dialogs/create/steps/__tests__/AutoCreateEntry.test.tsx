vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', async () => {
  const selector = await import('@renderer/components/ModelSelector')
  return {
    CherryCloudModelSelector: selector.ModelSelector
  }
})

import { cleanup, render, screen } from '@testing-library/react'
import { useForm } from 'react-hook-form'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { Form } from '@cherrystudio/ui'

import type { ResourceCreateWizardFormValues, ResourceCreateWizardKind } from '../../types'
import { AutoCreateEntry } from '../AutoCreateEntry'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/ModelSelector', () => ({
  ModelSelector: () => null
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: () => ({ model: undefined })
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderDisplayName: () => ''
}))

vi.mock('../CreateAvatarPicker', () => ({
  CreateAvatarPicker: () => <div data-testid="avatar-picker" />
}))

function Harness({ kind }: { kind: ResourceCreateWizardKind }) {
  const form = useForm<ResourceCreateWizardFormValues>({
    defaultValues: {
      avatar: '💬',
      avatarImage: null,
      name: '',
      description: '',
      agentType: 'pi-durable',
      permissionMode: 'auto',
      modelId: null,
      prompt: '',
      knowledgeBaseIds: [],
      skillIds: []
    }
  })

  return (
    <Form {...form}>
      <AutoCreateEntry
        kind={kind}
        form={form}
        portalContainer={null}
        fallbackAvatar="💬"
        includeAgentOnlyModels={kind === 'agent'}
        disabled={false}
        onImagePendingChange={vi.fn()}
      />
    </Form>
  )
}

afterEach(cleanup)

beforeAll(() => {
  HTMLElement.prototype.hasPointerCapture = () => false
  HTMLElement.prototype.setPointerCapture = () => {}
  HTMLElement.prototype.scrollIntoView = () => {}
})

describe('AutoCreateEntry', () => {
  it('shows the model runtime hint for agents but not for assistants', () => {
    const agentView = render(<Harness kind="agent" />)

    expect(screen.getByText('library.config.agent.field.model.runtime_hint')).toBeVisible()
    agentView.unmount()

    render(<Harness kind="assistant" />)
    expect(screen.queryByText('library.config.agent.field.model.runtime_hint')).not.toBeInTheDocument()
  })
})
