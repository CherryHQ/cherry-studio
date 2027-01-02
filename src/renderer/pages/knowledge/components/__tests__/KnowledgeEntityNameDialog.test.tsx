import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import KnowledgeEntityNameDialog from '../KnowledgeEntityNameDialog'
import RenameKnowledgeGroupDialog from '../RenameKnowledgeGroupDialog'

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { max: number }) =>
      (
        ({
          'common.cancel': '取消',
          'common.name': '名称',
          'common.group.name_max_length': `分组名称不能超过 ${options?.max} 个字符`,
          'knowledge.groups.rename_title': '重命名分组',
          'knowledge.groups.rename': '重命名',
          'knowledge.groups.error.failed_to_update': '重命名分组失败',
          'knowledge.name_required': '知识库名称为必填项'
        }) as Record<string, string>
      )[key] ?? key
  })
}))

const renderDialog = ({
  initialName = '',
  isSubmitting = false,
  submitErrorMessage = '提交失败',
  onSubmit = vi.fn().mockResolvedValue(undefined),
  onOpenChange = vi.fn(),
  warning
}: {
  initialName?: string
  isSubmitting?: boolean
  submitErrorMessage?: string
  onSubmit?: (name: string) => Promise<void>
  onOpenChange?: (open: boolean) => void
  warning?: string
} = {}) => {
  render(
    <KnowledgeEntityNameDialog
      open
      title="重命名实体"
      submitLabel="提交"
      initialName={initialName}
      isSubmitting={isSubmitting}
      submitErrorMessage={submitErrorMessage}
      namePlaceholder="输入名称..."
      nameRequiredMessage="名称不能为空"
      onSubmit={onSubmit}
      onOpenChange={onOpenChange}
      warning={warning}
    />
  )

  return {
    onSubmit,
    onOpenChange
  }
}

describe('KnowledgeEntityNameDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('prefills the provided initial name', () => {
    renderDialog({ initialName: 'Research' })

    expect(screen.getByRole('heading', { name: '重命名实体' })).toBeInTheDocument()

    expect(screen.getByLabelText('名称')).toHaveValue('Research')
  })

  it('shows the consequence of the name when the caller supplies one', () => {
    renderDialog({ initialName: 'notes.md', warning: 'Reindexing the parent folder drops this name.' })

    expect(screen.getByText('Reindexing the parent folder drops this name.')).toBeInTheDocument()
  })

  it('shows no warning when the caller supplies none', () => {
    renderDialog({ initialName: 'notes.md' })

    expect(screen.queryByText(/Reindexing the parent folder/)).toBeNull()
  })

  it('shows validation when the name is empty', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)

    renderDialog({ onSubmit })

    fireEvent.click(screen.getByRole('button', { name: '提交' }))

    await waitFor(() => {
      expect(onSubmit).not.toHaveBeenCalled()
    })
    expect(screen.getByText('名称不能为空')).toBeInTheDocument()
  })

  it('submits the trimmed name without closing on success', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    const onOpenChange = vi.fn()

    renderDialog({ initialName: 'Research', onSubmit, onOpenChange })

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '  Archive  ' } })
    fireEvent.click(screen.getByRole('button', { name: '提交' }))

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith('Archive')
    })
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('shows the passed submit error message with the original failure when submission fails', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error('boom'))

    renderDialog({ initialName: 'Research', submitErrorMessage: '更新失败', onSubmit })

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'Archive' } })
    fireEvent.click(screen.getByRole('button', { name: '提交' }))

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith('Archive')
    })
    expect(screen.getByText('更新失败: boom')).toBeInTheDocument()
  })

  it('blocks long knowledge group names and keeps write failure details out of the dialog', async () => {
    const user = userEvent.setup()
    const groupId = '303e4567-e89b-42d3-a456-426614174000'
    const onSubmit = vi.fn().mockRejectedValue(new Error(`Write failed in PATCH /groups/${groupId}`))
    const onOpenChange = vi.fn()
    render(
      <RenameKnowledgeGroupDialog
        open
        initialName="Research"
        isSubmitting={false}
        onSubmit={onSubmit}
        onOpenChange={onOpenChange}
      />
    )

    const dialog = screen.getByRole('dialog', { name: '重命名分组' })
    const input = screen.getByRole('textbox', { name: '名称' })
    const save = screen.getByRole('button', { name: '重命名' })
    const longName = 'A'.repeat(65)
    await user.clear(input)
    await user.paste(longName)
    await user.click(save)

    expect(onSubmit).toHaveBeenCalledTimes(0)
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(input).toHaveValue(longName)
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('分组名称不能超过 64 个字符')

    await user.clear(input)
    await user.type(input, 'Archive')
    await user.click(save)

    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('Archive')
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(dialog).toBeInTheDocument()
    expect(input).toHaveValue('Archive')
    expect(screen.getByRole('alert').textContent).toBe('重命名分组失败')
  })
})
