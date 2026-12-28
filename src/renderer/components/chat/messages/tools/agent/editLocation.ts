import type { EditToolInput } from '../shared/agentToolTypes'

export function getEditLocation(input?: Omit<EditToolInput, 'file_path'>) {
  const start = input?.new_start_line
  if (!start || !Number.isSafeInteger(start) || start < 1 || input?.replace_all || !input?.new_string) return undefined

  // A patch can include unchanged lines on both sides of the edit.
  const before = (input.old_string ?? '').split(/\r?\n/)
  const after = input.new_string.split(/\r?\n/)
  if (before.at(-1) === '') before.pop()
  if (after.at(-1) === '') after.pop()
  let first = 0
  while (first < after.length && before[first] === after[first]) first++
  while (after.length > first && before.length > first && before.at(-1) === after.at(-1)) {
    before.pop()
    after.pop()
  }
  if (first === after.length) return undefined

  const line = start + first
  const endLine = start + after.length - 1
  return endLine > line ? { line, endLine } : { line }
}
