import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUiModule from '@cherrystudio/ui'
import type * as AppErrorDetailService from '@renderer/services/AppErrorDetailService'
import type { SystemSkillCandidate } from '@shared/types/skill'

import { SystemSkillDialog } from '../SystemSkillDialog'

const { importSkillMock, openErrorDetail, toastSuccess, useSystemSkillsMock } = vi.hoisted(() => ({
  importSkillMock: vi.fn(),
  openErrorDetail: vi.fn().mockResolvedValue('opened'),
  toastSuccess: vi.fn(),
  useSystemSkillsMock: vi.fn()
}))

const candidate: SystemSkillCandidate = {
  id: 'candidate-1',
  name: 'System Skill',
  filename: 'system-skill',
  directoryPath: '/home/test123/.codex/skills/system-skill',
  placements: [
    {
      sourceId: 'codex',
      sourceName: 'Codex',
      directoryPath: '/home/test123/.codex/skills/system-skill'
    }
  ],
  status: 'available'
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => (options?.name ? `${key}:${options.name}` : key)
  })
}))

vi.mock('@renderer/hooks/useSkills', () => ({
  useSystemSkills: useSystemSkillsMock
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { success: toastSuccess }
}))

vi.mock('@renderer/services/AppErrorDetailService', async (importOriginal) => ({
  ...(await importOriginal<typeof AppErrorDetailService>()),
  appErrorDetailService: { openAppErrorDetail: openErrorDetail }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  Alert: (await importOriginal<typeof CherryUiModule>()).Alert,
  ScrollArea: MockCherrystudioUI.ScrollArea,
  Button: ({ children, size, variant, ...props }: ComponentProps<'button'> & { size?: string; variant?: string }) => {
    void size
    void variant
    return (
      <button type="button" {...props}>
        {children}
      </button>
    )
  },
  Center: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children?: ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <header>{children}</header>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  EmptyState: ({ description, detail, title }: { description?: string; detail?: ReactNode; title?: string }) => (
    <div>
      {title ? <div>{title}</div> : null}
      {description ? <div>{description}</div> : null}
      {detail}
    </div>
  ),
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
  Spinner: ({ text }: { text?: ReactNode }) => <div>{text}</div>
}))

beforeEach(() => {
  vi.clearAllMocks()
  importSkillMock.mockResolvedValue({ id: 'system-skill-id' })
  useSystemSkillsMock.mockReturnValue({
    skills: [candidate],
    loading: false,
    error: null,
    importSkill: importSkillMock,
    importing: new Set<string>()
  })
})

describe('SystemSkillDialog', () => {
  it('imports a system skill without enabling it from skill management', async () => {
    const user = userEvent.setup()
    render(<SystemSkillDialog mode="manage" open onOpenChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'library.system_skill.import' }))

    expect(importSkillMock).toHaveBeenCalledWith(candidate, expect.anything())
    expect(toastSuccess).toHaveBeenCalledWith('library.system_skill.import_success:System Skill')
  })

  it('keeps an import failure inside the dialog with keyboard-reachable Details', async () => {
    const failure = new Error('import rejected')
    importSkillMock.mockImplementation(async (_skill, options?: { onFailure?: (cause: unknown) => void }) => {
      options?.onFailure?.(failure)
      return null
    })
    const user = userEvent.setup()
    render(<SystemSkillDialog mode="manage" open onOpenChange={vi.fn()} />)
    const dialog = screen.getByRole('dialog')

    await user.click(within(dialog).getByRole('button', { name: 'library.system_skill.import' }))

    expect(await within(dialog).findByText('settings.skills.installFailed:System Skill')).toBeVisible()
    expect(within(dialog).queryByText('import rejected')).not.toBeInTheDocument()
    const details = within(dialog).getByRole('button', { name: 'common.detail' })
    for (let step = 0; step < 10 && document.activeElement !== details; step++) await user.tab()
    expect(details).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(openErrorDetail).toHaveBeenCalledTimes(1))
    expect(openErrorDetail.mock.calls[0][0].context).toMatchObject({
      message: 'import rejected',
      source: 'skills',
      operation: 'skill.import_system',
      recordId: 'candidate-1'
    })
    expect(toastSuccess).not.toHaveBeenCalled()
  })

  it('imports without enabling from agent creation', async () => {
    const user = userEvent.setup()
    const onEnabled = vi.fn()
    render(
      <SystemSkillDialog mode="agent-create" open onOpenChange={vi.fn()} onEnabled={onEnabled} selectedSkillIds={[]} />
    )

    await user.click(screen.getByRole('button', { name: 'library.system_skill.import' }))

    expect(onEnabled).not.toHaveBeenCalled()
    expect(toastSuccess).toHaveBeenCalledWith('library.system_skill.import_success:System Skill')
  })

  it('shows an imported system skill as imported in skill management', () => {
    const registeredCandidate = { ...candidate, status: 'registered' as const, registeredSkillId: 'system-skill-id' }
    useSystemSkillsMock.mockReturnValue({
      skills: [registeredCandidate],
      loading: false,
      error: null,
      importSkill: importSkillMock,
      importing: new Set<string>()
    })

    render(<SystemSkillDialog mode="manage" open onOpenChange={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'library.system_skill.imported' })).toBeDisabled()
  })

  it('enables an imported skill for a new agent without importing it again', async () => {
    const user = userEvent.setup()
    const onEnabled = vi.fn()
    const registeredCandidate = { ...candidate, status: 'registered' as const, registeredSkillId: 'system-skill-id' }
    useSystemSkillsMock.mockReturnValue({
      skills: [registeredCandidate],
      loading: false,
      error: null,
      importSkill: importSkillMock,
      importing: new Set<string>()
    })

    render(
      <SystemSkillDialog mode="agent-create" open onOpenChange={vi.fn()} onEnabled={onEnabled} selectedSkillIds={[]} />
    )

    await user.click(screen.getByRole('button', { name: 'library.action.enable' }))

    expect(onEnabled).toHaveBeenCalledWith('system-skill-id')
    expect(importSkillMock).not.toHaveBeenCalled()
    expect(toastSuccess).toHaveBeenCalledWith('library.system_skill.enable_success:System Skill')
  })

  it('shows a selected imported skill as enabled during agent creation', () => {
    const registeredCandidate = { ...candidate, status: 'registered' as const, registeredSkillId: 'system-skill-id' }
    useSystemSkillsMock.mockReturnValue({
      skills: [registeredCandidate],
      loading: false,
      error: null,
      importSkill: importSkillMock,
      importing: new Set<string>()
    })

    render(
      <SystemSkillDialog
        mode="agent-create"
        open
        onOpenChange={vi.fn()}
        onEnabled={vi.fn()}
        selectedSkillIds={['system-skill-id']}
      />
    )

    expect(screen.getByRole('button', { name: 'library.system_skill.enabled' })).toBeDisabled()
  })

  it('filters system skills by the search query', async () => {
    const user = userEvent.setup()
    useSystemSkillsMock.mockReturnValue({
      skills: [
        candidate,
        {
          ...candidate,
          id: 'candidate-2',
          name: 'Other Skill',
          directoryPath: '/home/test/.claude/skills/other-skill'
        }
      ],
      loading: false,
      error: null,
      importSkill: importSkillMock,
      importing: new Set<string>()
    })

    render(<SystemSkillDialog mode="manage" open onOpenChange={vi.fn()} />)

    const searchInput = screen.getByPlaceholderText('library.system_skill.search_placeholder')
    await waitFor(() => expect(searchInput).toHaveFocus())
    await user.keyboard('other')

    expect(screen.queryByText('System Skill')).not.toBeInTheDocument()
    expect(screen.getByText('Other Skill')).toBeInTheDocument()

    await user.clear(searchInput)
    await user.type(searchInput, '123')

    expect(screen.queryByText('System Skill')).not.toBeInTheDocument()
    expect(screen.queryByText('Other Skill')).not.toBeInTheDocument()
    expect(screen.getByText('common.no_results')).toBeInTheDocument()
  })

  it('shows a translated discover failure and details without the raw cause', () => {
    const failure = new Error('discover down')
    useSystemSkillsMock.mockReturnValue({
      skills: [],
      loading: false,
      error: failure.message,
      cause: failure,
      importSkill: importSkillMock,
      importing: new Set<string>()
    })

    render(<SystemSkillDialog mode="manage" open onOpenChange={vi.fn()} />)

    expect(screen.getByText('library.system_skill.load_failed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.detail' })).toBeInTheDocument()
    expect(screen.queryByText('discover down')).not.toBeInTheDocument()
  })
})
