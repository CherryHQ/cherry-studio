import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

/** en-US wording of `notes.move_into_subtree_rejected`; the scenario language is pinned to en-US. */
const REJECTED_TOAST = en['notes.move_into_subtree_rejected']
/** en-US wording of `notes.move_failed`, the generic error a rejected move must never surface. */
const MOVE_FAILED_TOAST = en['notes.move_failed']

const SOURCE = 'MP-236 Source'
const CHILD = 'MP-236 Child'
const GRANDCHILD = 'MP-236 Grandchild'
const LEAF = 'MP-236 Leaf'
const TARGET = 'MP-236 Target'
const OCCUPANT = 'MP-236 Occupant'
/** Folder rows in tree order once the source folder and its subfolder are expanded. */
const SOURCE_ROWS = [SOURCE, GRANDCHILD, LEAF, CHILD, TARGET]
/** The tree after the move: depth-first order places the moved subtree inside the target folder. */
const MOVED_ROWS = [TARGET, SOURCE, GRANDCHILD, LEAF, CHILD, OCCUPANT]
const LAYOUT = {
  [`${SOURCE}/${CHILD}.md`]: '# MP-236 Child\n',
  [`${SOURCE}/${GRANDCHILD}/${LEAF}.md`]: '# MP-236 Leaf\n',
  [`${TARGET}/${OCCUPANT}.md`]: '# MP-236 Occupant\n'
}
const SOURCE_ENTRIES = [
  SOURCE,
  `${SOURCE}/${CHILD}.md`,
  `${SOURCE}/${GRANDCHILD}`,
  `${SOURCE}/${GRANDCHILD}/${LEAF}.md`,
  TARGET,
  `${TARGET}/${OCCUPANT}.md`
]
const MOVED_ENTRIES = [
  TARGET,
  `${TARGET}/${OCCUPANT}.md`,
  `${TARGET}/${SOURCE}`,
  `${TARGET}/${SOURCE}/${CHILD}.md`,
  `${TARGET}/${SOURCE}/${GRANDCHILD}`,
  `${TARGET}/${SOURCE}/${GRANDCHILD}/${LEAF}.md`
]
/** Fractions of a row's height that TreeView resolves to the `before`, `inside` and `after` drop positions. */
const BEFORE = 0.15
const INSIDE = 0.5
const AFTER = 0.85
/** Hovering the dragged folder over its own rows, each followed by the position the drop would take. */
const FORBIDDEN_HOVERS = [
  [CHILD, INSIDE],
  [GRANDCHILD, INSIDE],
  [GRANDCHILD, BEFORE],
  [GRANDCHILD, AFTER],
  [LEAF, INSIDE],
  [SOURCE, INSIDE]
] as const

/**
 * MP-236 (PR #27710): dragging a Notes folder over itself or over a row inside its own subtree shows no drop
 * indicator on those rows, and dropping there is rejected with a warning toast while the tree on disk stays as
 * it was. Dropping the same folder onto an unrelated folder still moves it.
 *
 * The drag is the real HTML5 one: the mouse is pressed on the source row and moved past Blink's drag threshold,
 * after which Playwright relays every mouse move as a `dragover` at that point. The TreeView drag hook,
 * FileTreeRow indicators, NotesPage move handler, toast store and file IPC therefore all run.
 */
export async function notesFolderSubtreeDrop(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const directory = join(app.paths.evidence, 'MP-236')
  const notesDirectory = join(directory, 'notes')
  // Leftovers of an earlier run would add rows to the exact tree checks below.
  await rm(directory, { recursive: true, force: true })
  for (const [file, content] of Object.entries(LAYOUT)) {
    await mkdir(dirname(join(notesDirectory, file)), { recursive: true })
    await writeFile(join(notesDirectory, file), content)
  }
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  /** Every file and folder below the notes root, with forward slashes on both platforms. */
  const entries = async () =>
    (await readdir(notesDirectory, { recursive: true })).map((entry) => entry.replaceAll('\\', '/')).sort()
  const preferences = await page.evaluate(async () => ({
    path: await window.api.preference.get('feature.notes.path'),
    sortType: await window.api.preference.get('feature.notes.sort_type')
  }))
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'Dropping the folder onto itself is rejected silently: the tree drag hook ignores a self-drop before the move ' +
      'handler runs, so only drops onto descendants raise the warning toast. The self-drop is verified by the ' +
      'unchanged disk and tree.'
  })

  try {
    await page.evaluate(
      (path) =>
        window.api.preference.setMultiple({ 'feature.notes.path': path, 'feature.notes.sort_type': 'sort_a2z' }),
      notesDirectory
    )
    await page.reload()
    await selectSidebarApp(page, 'Notes')
    const navigation = page.locator('[data-ui~="notes.navigation"]')
    const tree = navigation.getByRole('treeitem')
    const row = (name: string) => tree.and(navigation.getByTitle(name, { exact: true }))
    const titles = () => tree.evaluateAll((rows) => rows.map((item) => item.getAttribute('title')))
    const expand = async (name: string) => {
      await expect(row(name)).toBeVisible()
      if ((await row(name).getAttribute('aria-expanded')) === 'false') await row(name).click()
      await expect(row(name)).toHaveAttribute('aria-expanded', 'true')
    }
    await expand(SOURCE)
    await expand(GRANDCHILD)
    expect(await titles()).toEqual(SOURCE_ROWS)
    expect(await entries()).toEqual(SOURCE_ENTRIES)

    const paint = (name: string) =>
      row(name).evaluate((element) => ({
        ring: getComputedStyle(element).boxShadow,
        before: getComputedStyle(element, '::before').content,
        after: getComputedStyle(element, '::after').content
      }))
    // The three drop indicators FileTreeRow paints: the `inside` ring and the `before`/`after` bars.
    const baseline = new Map(await Promise.all(SOURCE_ROWS.map(async (name) => [name, await paint(name)] as const)))
    const indicated = async (name: string) => {
      const current = await paint(name)
      const rest = baseline.get(name)!
      return current.ring !== rest.ring || current.before !== rest.before || current.after !== rest.after
    }
    const point = async (name: string, vertical = INSIDE) => {
      const box = await row(name).boundingBox()
      if (!box) throw new Error(`Notes row "${name}" has no visible bounds`)
      return { x: box.x + box.width / 2, y: box.y + box.height * vertical }
    }
    const dragOver = async (name: string, vertical = INSIDE) => {
      const { x, y } = await point(name, vertical)
      await page.mouse.move(x, y, { steps: 4 })
      // Blink sends only dragenter when the drag target changes and defers dragover to the next drag event
      // on the same target, so a second move on the spot is what makes the row receive dragover and paint
      // its drop indicator.
      await page.mouse.move(x, y)
    }
    /** Presses the source row, starts the drag, runs the steps, and releases the button even when a step fails. */
    const drag = async (steps: (drop: () => Promise<void>) => Promise<void>) => {
      await row(SOURCE).hover()
      const { x, y } = await point(SOURCE)
      await page.mouse.down()
      let dropped = false
      try {
        // Moving past Blink's drag threshold with the button held fires dragstart; later moves become dragovers.
        await page.mouse.move(x + 12, y, { steps: 4 })
        await expect(row(SOURCE)).toHaveCSS('opacity', '0.5', { timeout: 5_000 })
        await steps(async () => {
          dropped = true
          await page.mouse.up()
        })
      } finally {
        if (!dropped) await page.mouse.up().catch(() => undefined)
      }
    }
    const showsIndicator = (name: string) => expect.poll(() => indicated(name)).toBe(true)
    const showsNoIndicator = (name: string) => expect.poll(() => indicated(name)).toBe(false)
    const alerts = page.locator('[aria-label="notifications"] [role="alert"]')
    const rejection = alerts.filter({ hasText: REJECTED_TOAST })
    const expectUnchanged = () =>
      expect
        .poll(async () => ({ rows: await titles(), entries: await entries() }))
        .toEqual({
          rows: SOURCE_ROWS,
          entries: SOURCE_ENTRIES
        })

    await test.step('Dragging over its own rows shows no drop indicator, and a drop into the subtree is rejected', async () => {
      await drag(async (drop) => {
        for (const [index, [name, vertical]] of FORBIDDEN_HOVERS.entries()) {
          // The unrelated folder lights up first, at every drop position in turn, and goes dark once this row
          // takes the dragover, which proves the row was hit before it is read as indicator-free.
          const control = [INSIDE, BEFORE, AFTER][index % 3]
          await dragOver(TARGET, control)
          await showsIndicator(TARGET)
          await dragOver(name, vertical)
          await showsNoIndicator(TARGET)
          expect(await indicated(name)).toBe(false)
        }
        await dragOver(GRANDCHILD)
        expect(await indicated(GRANDCHILD)).toBe(false)
        await attachScreenshot('MP-236 folder dragged over its own subtree')
        await drop()
      })
      await expect(rejection).toBeVisible()
      await expect(alerts.filter({ hasText: MOVE_FAILED_TOAST })).toHaveCount(0)
      await expect(row(SOURCE)).toHaveCSS('opacity', '1')
      await expectUnchanged()
      await attachScreenshot('MP-236 drop inside the dragged subtree rejected with a warning')
      // Re-read once the toast is gone so a delayed move cannot slip past the first check.
      await expect(rejection).toBeHidden({ timeout: 10_000 })
      await expectUnchanged()
    })

    await test.step('Dropping the folder onto itself leaves the tree unchanged', async () => {
      await drag(async (drop) => {
        await dragOver(SOURCE)
        expect(await indicated(SOURCE)).toBe(false)
        await drop()
      })
      await expect(row(SOURCE)).toHaveCSS('opacity', '1')
      await expectUnchanged()
    })

    await test.step('Dropping the folder onto an unrelated folder still moves it', async () => {
      await drag(async (drop) => {
        await dragOver(TARGET)
        await showsIndicator(TARGET)
        await drop()
      })
      await expect.poll(entries).toEqual(MOVED_ENTRIES)
      await expect(row(SOURCE)).toHaveCSS('opacity', '1')
      // The watcher-driven tree re-renders after the disk: wait until the source is no longer a root row.
      await expect.poll(async () => (await titles()).indexOf(SOURCE)).toBeGreaterThan(0)
      await expand(TARGET)
      // Depth-first order puts the moved subtree right after the target's own note.
      await expect.poll(async () => (await titles()).indexOf(SOURCE)).toBe(MOVED_ROWS.indexOf(SOURCE))
      await expand(SOURCE)
      await expand(GRANDCHILD)
      await expect.poll(titles).toEqual(MOVED_ROWS)
      await expect(alerts).toHaveCount(0)
      await attachScreenshot('MP-236 folder moved into the unrelated folder')
    })
  } finally {
    await page.evaluate(
      ({ path, sortType }) =>
        window.api.preference.setMultiple({ 'feature.notes.path': path, 'feature.notes.sort_type': sortType }),
      preferences
    )
  }
}
