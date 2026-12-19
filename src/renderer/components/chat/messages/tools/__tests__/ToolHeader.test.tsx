import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import ToolHeader from '../ToolHeader'

describe('ToolHeader command preview', () => {
  it.each([
    ['sleep 35', 'sleep 35'],
    ["echo 'a  b'\n", "echo 'a  b'"],
    ["\r\n  \r\n\tprintf 'a  b'\r\necho next", "\tprintf 'a  b'…"],
    ['x'.repeat(160), 'x'.repeat(160)],
    ['x'.repeat(160) + '\nnext', 'x'.repeat(159) + '…'],
    ['  ' + 'x'.repeat(180), '  ' + 'x'.repeat(157) + '…'],
    ["echo 'a  b' && " + 'x'.repeat(180), "echo 'a  b'…"]
  ])('summarizes %j on one line and keeps the original title', (command, summary) => {
    render(<ToolHeader toolName="Bash" args={{ command }} />)
    const preview = screen.getByTestId('tool-command-preview')
    expect(preview.title).toBe(command)
    expect(preview.textContent).toBe(summary)
    expect(preview.textContent.length).toBeLessThanOrEqual(160)
  })

  it('keeps the BashOutput command visible', () => {
    render(<ToolHeader toolName="BashOutput" args={{ command: 'sleep 35' }} />)
    expect(screen.getByTitle('sleep 35')).toHaveTextContent('sleep 35')
  })

  it.each(['Write', 'Edit'])('does not expose a command field on %s', (toolName) => {
    render(<ToolHeader toolName={toolName} args={{ file_path: '/tmp/example.ts', command: 'private' }} />)
    expect(screen.queryByTestId('tool-command-preview')).not.toBeInTheDocument()
  })
})
