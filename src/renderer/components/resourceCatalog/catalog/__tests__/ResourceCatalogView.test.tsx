import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ResourceItem } from '@renderer/types/resourceCatalog'

import { ResourceCatalogView } from '../ResourceCatalogView'

const {
  dialogImplementationsLoadedMock,
  refetchMock,
  resourceCatalogControllerMock,
  resourceCreateWizardMock,
  resourceGridMock,
  systemSkillDialogMock
} = vi.hoisted(() => ({
  dialogImplementationsLoadedMock: vi.fn(),
  refetchMock: vi.fn(),
  resourceCatalogControllerMock: vi.fn(),
  resourceCreateWizardMock: vi.fn(),
  resourceGridMock: vi.fn(),
  systemSkillDialogMock: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        ({
          'common.error': 'Error',
          'common.retry': 'Retry'
        }) satisfies Record<string, string>
      )[key] ?? key
  })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Alert: ({ action, description, message }: { action?: ReactNode; description?: ReactNode; message?: ReactNode }) => (
    <div role="alert">
      {message}
      {description}
      {action}
    </div>
  ),
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void; size?: string; variant?: string }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  )
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/create', () => {
  dialogImplementationsLoadedMock('create')
  return {
    ResourceCreateWizard: (props: { kind: string; open: boolean; onStartConversation: (id: string) => void }) => {
      resourceCreateWizardMock(props)
      return props.open ? (
        <div data-kind={props.kind} data-testid="resource-create-wizard">
          <button type="button" onClick={() => props.onStartConversation('created-id')}>
            start conversation
          </button>
        </div>
      ) : null
    }
  }
})
vi.mock('@renderer/components/resourceCatalog/dialogs/delete', () => ({
  ResourceDeleteConfirmDialog: () => null
}))
vi.mock('@renderer/components/resourceCatalog/dialogs/edit', () => {
  dialogImplementationsLoadedMock('edit')
  return {
    ResourceEditDialogHost: () => null
  }
})
vi.mock('@renderer/components/resourceCatalog/dialogs/skill', () => {
  dialogImplementationsLoadedMock('skill')
  return {
    ImportSkillDialog: () => null,
    SkillMarketplaceDialog: () => null,
    SystemSkillDialog: (props: { mode: 'manage' | 'agent-create' }) => {
      systemSkillDialogMock(props)
      return null
    }
  }
})

vi.mock('@renderer/hooks/agent/useAgentModelFilter', () => ({
  useAgentModelFilter: () => () => true
}))

vi.mock('@renderer/hooks/resourceCatalog/useResourceCatalogController', () => ({
  useResourceCatalogController: resourceCatalogControllerMock
}))

vi.mock('../ResourceGrid', () => ({
  ResourceGrid: (props: { toolbarLeading?: ReactNode }) => {
    resourceGridMock(props)

    return <div data-testid="resource-grid">{props.toolbarLeading}</div>
  }
}))

function createController(resourceError?: Error, resources: ResourceItem[] = []) {
  return {
    resourceError,
    refetch: refetchMock,
    gridProps: {
      activeResourceType: 'agent',
      isLoading: false,
      onCreate: vi.fn(),
      onDelete: vi.fn(),
      onEdit: vi.fn(),
      onOpenSkillMarketplace: vi.fn(),
      onOpenSystemSkills: vi.fn(),
      onSearchChange: vi.fn(),
      resources,
      search: ''
    },
    dialogs: {
      createDialogOpen: false,
      creatingResource: false,
      deleteConfirm: null,
      editDialogTarget: null,
      handleCreateDialogOpenChange: vi.fn(),
      handleSubmitCreateResource: vi.fn(),
      setDeleteConfirm: vi.fn(),
      setEditDialogTarget: vi.fn(),
      setSkillImportOpen: vi.fn(),
      setSkillMarketplaceOpen: vi.fn(),
      setSystemSkillOpen: vi.fn(),
      skillImportOpen: false,
      skillMarketplaceOpen: false,
      systemSkillOpen: false
    }
  }
}

describe('ResourceCatalogView', () => {
  beforeEach(() => {
    dialogImplementationsLoadedMock.mockClear()
    refetchMock.mockClear()
    resourceCatalogControllerMock.mockReset()
    resourceCreateWizardMock.mockClear()
    resourceGridMock.mockClear()
    systemSkillDialogMock.mockClear()
    resourceCatalogControllerMock.mockReturnValue(createController())
  })

  it('loads dialog implementations only after activation and keeps the dialog host mounted', async () => {
    const inactiveController = createController()
    resourceCatalogControllerMock.mockReturnValue(inactiveController)
    const { rerender } = render(<ResourceCatalogView resourceType="agent" />)

    expect(dialogImplementationsLoadedMock).not.toHaveBeenCalled()

    resourceCatalogControllerMock.mockReturnValue({
      ...inactiveController,
      dialogs: {
        ...inactiveController.dialogs,
        createDialogOpen: true
      }
    })
    rerender(<ResourceCatalogView resourceType="agent" />)

    expect(await screen.findByTestId('resource-create-wizard')).toHaveAttribute('data-kind', 'agent')

    resourceCatalogControllerMock.mockReturnValue(inactiveController)
    rerender(<ResourceCatalogView resourceType="agent" />)

    expect(screen.queryByTestId('resource-create-wizard')).not.toBeInTheDocument()
  })

  it('opens a conversation with the new agent through onOpenAgentChat', async () => {
    const controller = createController()
    resourceCatalogControllerMock.mockReturnValue({
      ...controller,
      dialogs: { ...controller.dialogs, createDialogOpen: true }
    })
    const onOpenAgentChat = vi.fn()
    render(<ResourceCatalogView resourceType="agent" onOpenAgentChat={onOpenAgentChat} />)

    fireEvent.click(await screen.findByRole('button', { name: 'start conversation' }))

    expect(onOpenAgentChat).toHaveBeenCalledExactlyOnceWith('created-id')
  })

  it('filters controller resources before rendering the grid', () => {
    const enabledSkill = { id: 'enabled', type: 'skill', raw: { isGlobalEnabled: true } } as ResourceItem
    const disabledSkill = { id: 'disabled', type: 'skill', raw: { isGlobalEnabled: false } } as ResourceItem
    resourceCatalogControllerMock.mockReturnValue(createController(undefined, [enabledSkill, disabledSkill]))

    render(
      <ResourceCatalogView
        resourceType="skill"
        filterResource={(resource) => resource.type === 'skill' && resource.raw.isGlobalEnabled}
      />
    )

    expect(resourceGridMock).toHaveBeenCalledWith(
      expect.objectContaining({ resources: [enabledSkill], hasHiddenResources: false })
    )
  })

  it('tells the grid when an external filter hides every available resource', () => {
    const disabledSkill = { id: 'disabled', type: 'skill', raw: { isGlobalEnabled: false } } as ResourceItem
    resourceCatalogControllerMock.mockReturnValue(createController(undefined, [disabledSkill]))

    render(
      <ResourceCatalogView
        resourceType="skill"
        filterResource={(resource) => resource.type === 'skill' && resource.raw.isGlobalEnabled}
      />
    )

    expect(resourceGridMock).toHaveBeenCalledWith(expect.objectContaining({ resources: [], hasHiddenResources: true }))
  })

  it('keeps toolbar leading available when the catalog enters the error state', () => {
    resourceCatalogControllerMock.mockReturnValue(createController(new Error('catalog failed')))

    render(<ResourceCatalogView resourceType="agent" toolbarLeading={<button type="button">Toggle sidebar</button>} />)

    expect(screen.queryByTestId('resource-grid')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Toggle sidebar' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('catalog failed')

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(refetchMock).toHaveBeenCalledOnce()
  })
})
