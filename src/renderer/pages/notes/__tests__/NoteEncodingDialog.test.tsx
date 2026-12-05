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

  it('updates live preview when switching encodings and confirms the chosen encoding', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    render(
      <NoteEncodingDialog
        open
        files={[{ name: 'mixed.md', bytes: mixedGbkBytes }]}
        defaultEncoding="windows-1252"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    )

    expect(screen.getByText('## Renderer Ïû·ÑÕß')).toBeTruthy()

    const select = screen.getByLabelText<HTMLSelectElement>('notes.encoding_dialog.encoding_label')
    fireEvent.change(select, { target: { value: 'gb18030' } })

    expect(screen.getByText('## Renderer 消费者')).toBeTruthy()

    fireEvent.click(screen.getByText('notes.encoding_dialog.confirm'))
    expect(onConfirm).toHaveBeenCalledWith('gb18030')
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('calls onCancel without confirming when cancelled', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    render(
      <NoteEncodingDialog
        open
        files={[{ name: 'mixed.md', bytes: mixedGbkBytes }]}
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
