import { fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children, onClick, disabled }: any) =>
    React.createElement('button', { type: 'button', onClick, disabled }, children),
  Dialog: ({ open, children }: any) => (open ? React.createElement('div', { role: 'dialog' }, children) : null),
  DialogContent: ({ children }: any) => React.createElement('div', null, children),
  DialogDescription: ({ children }: any) => React.createElement('p', null, children),
  DialogFooter: ({ children }: any) => React.createElement('div', null, children),
  DialogHeader: ({ children }: any) => React.createElement('div', null, children),
  DialogTitle: ({ children }: any) => React.createElement('h2', null, children),
  Label: ({ children, htmlFor }: any) => React.createElement('label', { htmlFor }, children),
  Select: ({ value, onValueChange, children }: any) => {
    const items: Array<{ value: string; label: string }> = []
    let triggerId: string | undefined
    const walk = (node: React.ReactNode) => {
      for (const child of Array.isArray(node) ? node : [node]) {
        if (!React.isValidElement<any>(child)) continue
        if (child.props.id) triggerId = child.props.id
        if (child.props.value !== undefined && child.type === SelectItemMock) {
          items.push({ value: child.props.value, label: String(child.props.children) })
        }
        if (child.props.children) walk(child.props.children)
      }
    }
    walk(children)
    return React.createElement(
      'select',
      {
        id: triggerId,
        value,
        onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onValueChange?.(event.target.value)
      },
      items.map((item) => React.createElement('option', { key: item.value, value: item.value }, item.label))
    )
  },
  SelectContent: ({ children }: any) => React.createElement(React.Fragment, null, children),
  SelectItem: SelectItemMock,
  SelectTrigger: ({ children }: any) => React.createElement(React.Fragment, null, children),
  SelectValue: () => null
}))

function SelectItemMock({ children }: { value: string; children: React.ReactNode }) {
  return React.createElement('option', null, children)
}

import NoteEncodingDialog from '../NoteEncodingDialog'

describe('NoteEncodingDialog', () => {
  const mixedGbkBytes = Uint8Array.from([
    0x23, 0x23, 0x20, 0x52, 0x65, 0x6e, 0x64, 0x65, 0x72, 0x65, 0x72, 0x20, 0xcf, 0xfb, 0xb7, 0xd1, 0xd5, 0xdf
  ])
  const frenchWin1252Bytes = Uint8Array.from([
    0x23, 0x20, 0x43, 0x61, 0x66, 0xe9, 0x0a, 0x52, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x20, 0x64, 0x75, 0x20, 0x70, 0x72,
    0x6f, 0x6a, 0x65, 0x74, 0x20, 0x3a, 0x20, 0x63, 0x6f, 0xfb, 0x74, 0x20, 0x70, 0x72, 0xe9, 0x76, 0x75, 0x2c, 0x20,
    0x32, 0x30, 0x20, 0x80, 0x2e
  ])

  it('updates live preview, disables confirm on decode error, and confirms the per-file encoding map', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    render(
      <NoteEncodingDialog
        open
        files={[{ fileIndex: 2, name: 'mixed.md', bytes: mixedGbkBytes }]}
        defaultEncoding="windows-1252"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    )

    expect(screen.getByText('## Renderer Ïû·ÑÕß')).toBeTruthy()

    const select = screen.getByLabelText<HTMLSelectElement>('notes.encoding_dialog.encoding_label')
    const confirmButton = screen.getByText<HTMLButtonElement>('notes.encoding_dialog.confirm')

    fireEvent.change(select, { target: { value: 'euc-jp' } })
    expect(screen.getByText('notes.encoding_dialog.preview_error')).toBeTruthy()
    expect(confirmButton.disabled).toBe(true)

    fireEvent.change(select, { target: { value: 'gb18030' } })
    expect(screen.getByText('## Renderer 消费者')).toBeTruthy()
    expect(confirmButton.disabled).toBe(false)

    fireEvent.click(confirmButton)
    expect(onConfirm).toHaveBeenCalledWith({ 2: 'gb18030' })
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('requires reviewing every legacy file in a mixed batch and tracks each encoding separately', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    render(
      <NoteEncodingDialog
        open
        files={[
          { fileIndex: 0, name: 'minutes.md', bytes: frenchWin1252Bytes },
          { fileIndex: 1, name: 'mixed.md', bytes: mixedGbkBytes }
        ]}
        defaultEncoding="windows-1252"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    )

    const confirmButton = screen.getByText<HTMLButtonElement>('notes.encoding_dialog.confirm')
    expect(screen.getByText(/Résumé du projet : coût prévu, 20 €\./)).toBeTruthy()
    // Cannot confirm while the second file has not been reviewed yet.
    expect(confirmButton.disabled).toBe(true)

    const fileSelect = screen.getByLabelText<HTMLSelectElement>('notes.encoding_dialog.file_label')
    fireEvent.change(fileSelect, { target: { value: '1' } })
    expect(screen.getByText('## Renderer Ïû·ÑÕß')).toBeTruthy()

    const encodingSelect = screen.getByLabelText<HTMLSelectElement>('notes.encoding_dialog.encoding_label')
    fireEvent.change(encodingSelect, { target: { value: 'gb18030' } })
    expect(screen.getByText('## Renderer 消费者')).toBeTruthy()
    expect(confirmButton.disabled).toBe(false)

    fireEvent.click(confirmButton)
    expect(onConfirm).toHaveBeenCalledWith({ 0: 'windows-1252', 1: 'gb18030' })
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('calls onCancel without confirming when cancelled', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    render(
      <NoteEncodingDialog
        open
        files={[{ fileIndex: 0, name: 'mixed.md', bytes: mixedGbkBytes }]}
        defaultEncoding="gb18030"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    )

    fireEvent.click(screen.getByText('common.cancel'))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })
})
