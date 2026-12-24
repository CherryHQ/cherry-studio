import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

function rowLayoutErrors(files: Record<string, string>) {
  return lintSources(files, { denyWarnings: true }).diagnostics.filter((d) => d.code.startsWith('chat-row-layout('))
}

it('rejects content-width chevron rows and accepts stretched or overlay triggers', () => {
  const bad =
    'import { ChevronDown } from \'lucide-react\'\nexport const Row = () => <button className="w-fit"><ChevronDown /></button>\n'
  const good =
    'import { ChevronDown } from \'lucide-react\'\nexport const Row = () => <button className="flex-1"><ChevronDown /></button>\nexport const Overlay = () => <button className="shrink-0 after:absolute after:inset-0"><ChevronDown /></button>\n'
  const errors = rowLayoutErrors({
    'src/renderer/components/chat/messages/blocks/BadChevronRow.tsx': bad,
    'src/renderer/components/chat/messages/blocks/GoodChevronRow.tsx': good
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/renderer/components/chat/messages/blocks/BadChevronRow.tsx', 'chat-row-layout(no-content-width-chevron)', 2]
  ])
})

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
