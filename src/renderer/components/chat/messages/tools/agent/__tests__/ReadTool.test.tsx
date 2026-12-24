import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'

import { AgentToolCallCard } from '../AgentToolCallCard'

it.each(['private contents', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }]])(
  'keeps Read path-only for stored results (%#)',
  (output) => {
    const { container } = render(
      <AgentToolCallCard
        toolName="Read"
        input={{ file_path: 'src/net/my file.ts', offset: 18 }}
        output={output as never}
        status="done"
      />
    )
    const fileLabel = screen.getByText('my file.ts')
    expect(fileLabel).toHaveTextContent(/^my file\.ts:18$/)
    expect(screen.getByText('src/net/my file.ts')).toBeInTheDocument()
    expect(container).not.toHaveTextContent('private contents')
    expect(screen.queryByRole('button')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
  }
)
