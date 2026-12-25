// The checkbox is an inline-level box, so by default it aligns to its text baseline.
// When the check indicator (an SVG) mounts on check, that baseline moves and the whole
// box nudges up/down in the row. `align-middle` aligns it by its box center instead —
// independent of the indicator — so it stays put; `inline-flex items-center justify-center`
// keeps the indicator centered within the box. Applies to both row and header checkboxes.
export const knowledgeDataSourceCheckboxClassName =
  'inline-flex items-center justify-center align-middle text-foreground hover:bg-accent data-[state=checked]:border-border-selected data-[state=checked]:bg-background-subtle data-[state=checked]:text-foreground focus-visible:border-ring'

// Keep the header and virtualized rows aligned. In narrow lists the name spans
// type, status and updated time, with the checkbox and actions flanking both lines.
export const KNOWLEDGE_ITEM_ROW_GRID = [
  'grid grid-cols-[2.5rem_minmax(0,1fr)_4rem_7rem_6rem_2rem] items-center gap-2',
  '@max-2xl:grid-cols-[2rem_minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1.5fr)_2rem] @max-2xl:gap-y-0',
  '@max-2xl:[&>:first-child]:row-span-2 @max-2xl:[&>:nth-child(2)]:col-span-3',
  '@max-2xl:[&>:last-child]:col-start-5 @max-2xl:[&>:last-child]:row-span-2 @max-2xl:[&>:last-child]:row-start-1'
].join(' ')
