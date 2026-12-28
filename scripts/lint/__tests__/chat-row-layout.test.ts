import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

function rowLayoutErrors(files: Record<string, string>) {
  return lintSources(files, { denyWarnings: true }).diagnostics.filter((d) => d.code.startsWith('chat-row-layout('))
}

it('requires empty:hidden on conditional slot wrappers inside gap layouts', () => {
  const bad =
    'export const Row = ({ actions }: { actions?: React.ReactNode }) => (\n  <div className="flex gap-1">{actions ? <div className="shrink-0">{actions}</div> : null}</div>\n)\n'
  const good =
    'export const Row = ({ actions }: { actions?: React.ReactNode }) => (\n  <div className="flex gap-1">{actions ? <div className="shrink-0 empty:hidden">{actions}</div> : null}</div>\n)\n'
  const errors = rowLayoutErrors({
    'src/renderer/components/chat/messages/blocks/BadSlotRow.tsx': bad,
    'src/renderer/components/chat/messages/blocks/GoodSlotRow.tsx': good
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/renderer/components/chat/messages/blocks/BadSlotRow.tsx', 'chat-row-layout(no-empty-slot-gap)', 2]
  ])
})
