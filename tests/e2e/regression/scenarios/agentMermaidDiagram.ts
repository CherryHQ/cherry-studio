import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, type JSHandle, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentEntity } from '@shared/data/types/agent'
import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { createAgent, openAgentFiles, selectAgent, selectAgentWorkspace } from '../helpers/agents'
import { sendChatMarker } from '../helpers/chat'
import { ensureCustomChatProvider } from '../helpers/models'
import { dismissOnboarding, selectSidebarApp } from '../helpers/navigation'
import { closeSettings, openSettingsSection } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

const DIAGRAM = 'diagram.mmd'
const BROKEN = 'broken.mmd'
const BIG = 'big.mermaid'
const DONE_LABEL = 'MP162 Diagram done'
const UPDATED_LABEL = 'MP162 Diagram updated'
const DIAGRAM_SOURCE = [
  'flowchart LR',
  '  A[MP162 Diagram start] --> B{MP162 Diagram ready?}',
  '  B -->|yes| C[MP162 Diagram]',
  '  B -->|no| D[MP162 Diagram retry]',
  '  D --> B',
  `  C --> E[${DONE_LABEL}]`,
  ''
].join('\n')
const BROKEN_LINE = '  A[MP162 Broken start] --> B[MP162 Broken end'
const BROKEN_SOURCE = `flowchart LR\n${BROKEN_LINE}\n`
const NOTE_LABEL = 'MP162_NOTE_ORIGINAL'
const NOTE_LABEL_UPDATED = 'MP162_NOTE_UPDATED'
const NOTE_NAME = 'MP-162 mermaid note'
/** Merman's own parse message, MermaidRenderService's deadline and worker failures: a readable refusal. */
const RENDER_FAILURE = /Diagram parse error|No Mermaid diagram type|took longer|stopped unexpectedly/i
const BIG_LAYERS = 10
const BIG_NODES_PER_LAYER = 22
const FILLER_FILES = Array.from({ length: 50 }, (_, index) => `zz-scroll-${String(index).padStart(2, '0')}.txt`)
/**
 * Longest tolerated gap between animation frames while a diagram renders. Worker rendering keeps the main
 * thread far below this; a main-thread layout or SVG insertion stalls frames for its whole duration.
 */
const MAX_FRAME_GAP_MS = 3000

function bigDiagram(): string {
  const lines = ['flowchart LR']
  for (let layer = 0; layer < BIG_LAYERS - 1; layer += 1) {
    for (let node = 0; node < BIG_NODES_PER_LAYER; node += 1) {
      for (const target of [node, (node + 3) % BIG_NODES_PER_LAYER]) {
        lines.push(
          `  n${layer}_${node}[MP162 layer ${layer} node ${node}] --> n${layer + 1}_${target}[MP162 layer ${layer + 1} node ${target}]`
        )
      }
    }
  }
  return lines.join('\n') + '\n'
}

function paragraphs(tag: string, count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `${tag} context ${index + 1}. ${'The diagram is drawn by the application. '.repeat(4)}`
  ).join('\n\n')
}

const NOTE_SOURCE = [
  '# MP-162 mermaid note',
  '',
  ...Array.from(
    { length: 30 },
    (_, index) => `MP162 note paragraph ${index + 1}: the live preview keeps scrolling while the diagram renders.`
  ),
  '',
  '```mermaid',
  'flowchart LR',
  `  A[MP162 note start] --> B{${NOTE_LABEL}}`,
  '  B -->|yes| C[MP162 note end]',
  '```',
  '',
  // Blank lines matter: a single newline is only a soft break inside one paragraph, so the live preview would keep
  // all ten lines in one text node that no exact text lookup can match.
  Array.from({ length: 10 }, (_, index) => `MP162 trailing paragraph ${index + 1}.`).join('\n\n'),
  ''
].join('\n')

interface Rect {
  left: number
  top: number
  width: number
  height: number
}

interface DiagramState {
  present: boolean
  nodes: number
  text: string
  /** Screen pixels per viewBox unit: 1 is the diagram's intrinsic size. */
  scale: number
  nodesRect: Rect | null
  hostRect: Rect
  fill: string | null
  textColor: string | null
  font: string | null
  fontSize: string | null
  bodyFont: string
  bodyFontSize: string
  hostBackground: string
  filteredElements: number
  nodeFilter: string | null
}

/** Reads the rendered diagram through the open shadow root of its `.mermaid` host. */
const readDiagram = (host: Locator) =>
  host.evaluate((element): DiagramState => {
    const svg = element.shadowRoot?.querySelector('svg') ?? null
    const union = (selector: string): Rect | null => {
      let left = Infinity
      let top = Infinity
      let right = -Infinity
      let bottom = -Infinity
      for (const part of svg?.querySelectorAll(selector) ?? []) {
        const rect = part.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) continue
        left = Math.min(left, rect.left)
        top = Math.min(top, rect.top)
        right = Math.max(right, rect.right)
        bottom = Math.max(bottom, rect.bottom)
      }
      return right === -Infinity ? null : { left, top, width: right - left, height: bottom - top }
    }
    const hostRect = element.getBoundingClientRect()
    const shape = svg?.querySelector('.node rect, .node polygon, .node circle, .node path') ?? null
    const label = svg?.querySelector('.node .label') ?? null
    const body = getComputedStyle(element.ownerDocument.body)
    return {
      present: svg !== null,
      nodes: svg?.querySelectorAll('.node').length ?? 0,
      text: svg?.textContent ?? '',
      scale: (svg?.querySelector('.root') as SVGGElement | null)?.getScreenCTM()?.a ?? 0,
      nodesRect: union('.node'),
      hostRect: { left: hostRect.left, top: hostRect.top, width: hostRect.width, height: hostRect.height },
      fill: shape ? getComputedStyle(shape).fill : null,
      nodeFilter: shape ? getComputedStyle(shape).filter : null,
      textColor: label ? getComputedStyle(label).color : null,
      font: label ? getComputedStyle(label).fontFamily : null,
      fontSize: label ? getComputedStyle(label).fontSize : null,
      bodyFont: body.fontFamily,
      bodyFontSize: body.fontSize,
      hostBackground: getComputedStyle(element).backgroundColor,
      filteredElements: svg?.querySelectorAll('[filter]').length ?? 0
    }
  })

const diagramPresent = async (host: Locator) => (await host.count()) > 0 && (await readDiagram(host)).present

const luminance = (color: string) => {
  const channels = /rgba?\((\d+), (\d+), (\d+)/.exec(color)
  if (!channels) throw new Error(`Unsupported colour: ${color}`)
  const [r = 0, g = 0, b = 0] = channels.slice(1, 4).map(Number)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

interface FrameSampler {
  frames: number[]
  stop(): void
}

async function startFrameSampler(page: Page) {
  return page.evaluateHandle((): FrameSampler => {
    const frames: number[] = []
    let handle = 0
    const sample = () => {
      frames.push(performance.now())
      handle = requestAnimationFrame(sample)
    }
    sample()
    return { frames, stop: () => cancelAnimationFrame(handle) }
  })
}

async function stopFrameSampler(sampler: JSHandle<FrameSampler>) {
  const frames = await sampler.evaluate((sampler) => {
    sampler.stop()
    return sampler.frames
  })
  await sampler.dispose()
  const gaps = frames.slice(1).map((time, index) => time - frames[index])
  return {
    frames: frames.length,
    durationMs: Math.round((frames.at(-1) ?? 0) - (frames[0] ?? 0)),
    maxGapMs: Math.round(Math.max(0, ...gaps)),
    gapsOver200Ms: gaps.filter((gap) => gap > 200).length
  }
}

const scrollOffsets = (root: Locator) =>
  root.evaluate((element) => {
    const scrollables = [element, ...element.querySelectorAll('*')].filter(
      (node) => node.scrollHeight > node.clientHeight + 1
    )
    return { count: scrollables.length, max: Math.max(0, ...scrollables.map((node) => node.scrollTop)) }
  })

interface Point {
  x: number
  y: number
}

/**
 * Click targets for the first rendered occurrence of `text` inside `scope`, in viewport coordinates. Highlighting
 * splits a code block into one text node per token, so the text nodes are joined for the search and the offsets are
 * mapped back onto DOM Ranges.
 */
async function locateText(scope: Locator, text: string): Promise<{ center: Point; behind: Point }> {
  // Clicks are placed by coordinates, so the scope must already be inside the viewport.
  await scope.scrollIntoViewIfNeeded()
  return scope.evaluate((element, text) => {
    const nodes: Text[] = []
    let joined = ''
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent) continue
      nodes.push(node as Text)
      joined += node.textContent
    }
    const start = joined.indexOf(text)
    if (start === -1) throw new Error(`"${text}" is not rendered inside the editor`)
    const boundary = (offset: number): [Text, number] => {
      let remaining = offset
      for (const node of nodes) {
        if (remaining <= node.data.length) return [node, remaining]
        remaining -= node.data.length
      }
      throw new Error(`Offset ${offset} of "${text}" lies outside the editor text`)
    }
    const rect = (from: number, to: number) => {
      const range = document.createRange()
      const [fromNode, fromOffset] = boundary(from)
      const [toNode, toOffset] = boundary(to)
      range.setStart(fromNode, fromOffset)
      range.setEnd(toNode, toOffset)
      return range.getBoundingClientRect()
    }
    const whole = rect(start, start + text.length)
    if (whole.width === 0) throw new Error(`"${text}" is not rendered inside the editor`)
    // The right half of the last character: a click there leaves the caret behind it.
    const last = rect(start + text.length - 1, start + text.length)
    return {
      center: { x: (whole.left + whole.right) / 2, y: (whole.top + whole.bottom) / 2 },
      behind: { x: last.right - last.width / 4, y: (last.top + last.bottom) / 2 }
    }
  }, text)
}

/** Centre of the first rendered occurrence of `text` inside `scope`, in viewport coordinates. */
async function textCenter(scope: Locator, text: string): Promise<Point> {
  return (await locateText(scope, text)).center
}

/**
 * Replaces `tail`, the end of the rendered line that ends with `text`. A click behind the last character puts the
 * caret at the line end; the End key would stop at a soft wrap instead.
 */
async function replaceLineTail(page: Page, editable: Locator, text: string, tail: string, replacement: string) {
  const { behind } = await locateText(editable, text)
  await page.mouse.click(behind.x, behind.y)
  for (let index = 0; index < tail.length; index += 1) await page.keyboard.press('Shift+ArrowLeft')
  // The replacement overwrites the DOM selection: a misplaced one is named here instead of garbling the diagram.
  expect(
    await page.evaluate(() => window.getSelection()?.toString() ?? ''),
    'Shift+ArrowLeft must select the line tail that the replacement overwrites'
  ).toBe(tail)
  await page.keyboard.type(replacement)
}

/**
 * MP-162: Mermaid diagrams render as diagrams everywhere they appear — workspace `.mmd` / `.mermaid` files in
 * the Agent file pane (contained, editable, error-tolerant, restart-proof), chat code blocks that follow the
 * theme, and Notes live-preview blocks — while the renderer never blocks the interface.
 * Only the chat model reply is mocked; the renderer, file pane, Notes editor and persisted data are real.
 */
export async function agentMermaidDiagram(app: RegressionApp, mainWindow: Page, testInfo: TestInfo): Promise<void> {
  let page = mainWindow
  const errors: string[] = []
  const watchErrors = () => page.on('pageerror', (error) => errors.push(error.message))
  watchErrors()
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attachMetrics = (name: string, body: unknown) =>
    testInfo.attach(name, { body: JSON.stringify(body), contentType: 'application/json' })
  const preferences = await page.evaluate(async () => ({
    theme: await window.api.preference.get('ui.theme_mode'),
    font: await window.api.preference.get('ui.theme_user.font_family'),
    naming: await window.api.preference.get('topic.naming.enabled'),
    notesPath: await window.api.preference.get('feature.notes.path'),
    view: await window.api.preference.get('feature.notes.default_view_mode'),
    edit: await window.api.preference.get('feature.notes.default_edit_mode')
  }))
  // Workspace fixtures are written by the case, never by a model, so every diagram source is exact.
  await writeFile(join(app.paths.workspace, DIAGRAM), DIAGRAM_SOURCE)
  await writeFile(join(app.paths.workspace, BROKEN), BROKEN_SOURCE)
  await writeFile(join(app.paths.workspace, BIG), bigDiagram())
  await Promise.all(
    FILLER_FILES.map((name, index) => writeFile(join(app.paths.workspace, name), `MP-162 filler ${index + 1}\n`))
  )
  const notesDirectory = await mkdtemp(join(app.paths.fixtures, 'mp162-notes-'))
  const notePath = join(notesDirectory, `${NOTE_NAME}.md`)
  await writeFile(notePath, NOTE_SOURCE)
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat reply; real Electron UI, worker rendering, IPC and persisted data. Does not validate external model quality.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'Refusing an oversized diagram is not provoked: Merman lays out the 220-node fixture in its worker well inside ' +
      'the 10 s deadline, so the case asserts the rendered outcome and keeps the alert wording check for a renderer ' +
      'that refuses. The deadline itself is covered by MermaidRenderService.test.ts "stops a render that overruns its deadline".'
  })
  const providerId = `regression-mp162-${Date.now()}`
  const topicName = app.resourceName('Mermaid code block')
  const assistantName = app.resourceName('Mermaid code block assistant')
  const agentName = app.resourceName('Mermaid Agent')
  let assistantId: string | undefined

  /**
   * A narrow file pane keeps the tree in the DOM under the open file, so isVisible() cannot tell whether a row takes
   * clicks; the toggle's pressed state is the product's "tree is shown" flag and a narrow header folds tabs into "All tabs".
   */
  const workbench = async () => {
    const pane = await openAgentFiles(page)
    const tree = pane.getByRole('tree')
    const overlay = pane.getByTestId('artifact-file-preview-overlay')
    const header = pane.getByTestId('agent-resource-header')
    const fileTab = (name: string) => header.getByRole('tab', { name, exact: true })
    const treeToggle = pane.getByRole('button', { name: en['agent.preview_pane.toggle_tree'], exact: true })
    const treeShown = async () =>
      (await treeToggle.count()) > 0 && (await treeToggle.getAttribute('aria-pressed')) === 'true'
    const showTree = async () => {
      if ((await treeToggle.count()) === 0) {
        // The toggle exists once the pane is wide or a file is open; a narrow pane without one shows only the tree.
        await expect(overlay).toHaveCount(0)
      } else {
        if (!(await treeShown())) await treeToggle.click()
        await expect(treeToggle).toHaveAttribute('aria-pressed', 'true')
      }
      await expect(tree).toBeVisible()
    }
    // Only a narrow pane with the tree revealed covers the file; a wide pane shows both.
    const showFile = async () => {
      if (!(await overlay.isVisible())) {
        await expect(treeToggle).toHaveAttribute('aria-pressed', 'true')
        await treeToggle.click()
        await expect(treeToggle).toHaveAttribute('aria-pressed', 'false')
      }
      await expect(overlay).toBeVisible()
    }
    const activateTab = async (name: string) => {
      if ((await fileTab(name).count()) === 0) {
        await header.getByRole('button', { name: en['webview.tabs.all'], exact: true }).click()
        await page.getByRole('menu').getByRole('menuitem', { name, exact: true }).click()
      } else {
        await fileTab(name).click()
      }
      await expect(fileTab(name)).toHaveAttribute('aria-selected', 'true')
    }
    return {
      pane,
      tree,
      overlay,
      fileTab,
      showTree,
      showFile,
      activateTab,
      openFile: async (name: string) => {
        if ((await fileTab(name).count()) === 0) {
          // Also reached for a tab folded into the overflow menu: selecting an open file from the tree activates it.
          await showTree()
          await tree.getByRole('treeitem', { name, exact: true }).click()
        } else {
          await fileTab(name).click()
        }
        await expect(fileTab(name)).toHaveAttribute('aria-selected', 'true')
        await showFile()
        return overlay
      }
    }
  }

  try {
    await page.evaluate(
      ({ path }) =>
        window.api.preference.setMultiple({
          'topic.naming.enabled': false,
          'feature.notes.path': path,
          'feature.notes.default_view_mode': 'edit',
          'feature.notes.default_edit_mode': 'preview'
        }),
      { path: notesDirectory }
    )
    const agentProviderId = await ensureCustomChatProvider(app, page)
    await closeSettings(page)
    await createAgent(page, {
      name: agentName,
      runtime: 'Pi',
      permission: 'Full Access',
      providerId: agentProviderId,
      model: app.config.customProvider.chatModel
    })
    await selectAgentWorkspace(app, page)
    const files = await workbench()
    const editToggle = () => files.overlay.getByRole('button', { name: en['common.edit'], exact: true })
    const previewToggle = () => files.overlay.getByRole('button', { name: en['common.preview'], exact: true })

    // 1) diagram.mmd opens as a diagram: centred, contained by the pane, never enlarged, no card or shadow.
    await test.step('MP-162 step 1: diagram.mmd previews as a contained diagram', async () => {
      await files.openFile(DIAGRAM)
      const host = files.overlay.locator('.mermaid')
      await expect(files.overlay.locator('[contenteditable="true"], textarea')).toHaveCount(0)
      await expect.poll(() => diagramPresent(host), { timeout: 30_000 }).toBe(true)
      const state = await readDiagram(host)
      expect(state.nodes).toBe(5)
      expect(state.text).toContain(DONE_LABEL)
      expect(state.filteredElements).toBe(0)
      expect(state.nodeFilter).toBe('none')
      expect(state.hostBackground).toBe('rgba(0, 0, 0, 0)')
      expect(state.scale, 'contain must not enlarge the diagram past its intrinsic size').toBeLessThanOrEqual(1.02)
      const nodes = state.nodesRect
      if (!nodes) throw new Error('The diagram has no laid-out nodes')
      const hostCenter = {
        x: state.hostRect.left + state.hostRect.width / 2,
        y: state.hostRect.top + state.hostRect.height / 2
      }
      expect(Math.abs(nodes.left + nodes.width / 2 - hostCenter.x)).toBeLessThanOrEqual(8)
      expect(Math.abs(nodes.top + nodes.height / 2 - hostCenter.y)).toBeLessThanOrEqual(8)
      expect(nodes.left).toBeGreaterThanOrEqual(state.hostRect.left)
      expect(nodes.left + nodes.width).toBeLessThanOrEqual(state.hostRect.left + state.hostRect.width)
      expect(nodes.top + nodes.height).toBeLessThanOrEqual(state.hostRect.top + state.hostRect.height)
      if (state.scale < 1)
        expect(nodes.width, 'a diagram wider than the pane shrinks to the pane width').toBeGreaterThan(
          state.hostRect.width - 40
        )
      attachMetrics('MP-162 diagram.mmd layout', { state })
      await screenshot('MP-162 diagram.mmd previewed as a contained diagram')
    })

    // 2) Edit shows the editable source; saving a changed line updates the diagram once back in Preview.
    await test.step('MP-162 step 2: edit, save and preview an updated diagram', async () => {
      await expect(editToggle()).toBeVisible()
      await editToggle().click()
      const editor = files.overlay.getByRole('textbox', { name: DIAGRAM, exact: true })
      await expect(editor).toContainText('flowchart LR')
      await expect(files.overlay.locator('.mermaid svg')).toHaveCount(0)
      const line = editor.locator('[data-line]').filter({ hasText: `E[${DONE_LABEL}]` })
      await expect(line).toHaveCount(1)
      // A double-click selects the word in one gesture. Pierre re-syncs its own selection after every key press,
      // so a run of Shift+ArrowLeft presses can lose one of them and leave a character of the old label behind.
      const word = await textCenter(line, 'done')
      await page.mouse.dblclick(word.x, word.y)
      await expect(editor).toBeFocused()
      // Pierre types only at its own selection: the overlay range is the sign that it has taken the word over.
      await expect(files.overlay.locator('[data-selection-range]').first()).toBeVisible()
      await editor.pressSequentially('updated')
      await expect(editor).toContainText(UPDATED_LABEL)
      await editor.press('ControlOrMeta+s')
      await expect
        .poll(async () => (await readFile(join(app.paths.workspace, DIAGRAM), 'utf8')).replace(/\r\n/g, '\n'))
        .toBe(DIAGRAM_SOURCE.replace(DONE_LABEL, UPDATED_LABEL))
      await screenshot('MP-162 diagram.mmd edited and saved')
      await previewToggle().click()
      await expect(editor).toHaveCount(0)
      const host = files.overlay.locator('.mermaid')
      await expect
        .poll(async () => ((await diagramPresent(host)) ? (await readDiagram(host)).text : ''), { timeout: 30_000 })
        .toContain(UPDATED_LABEL)
      expect((await readDiagram(host)).text).not.toContain(DONE_LABEL)
      await screenshot('MP-162 diagram updated after saving the edited line')
    })

    // 3) broken.mmd reports a readable parse error in place; fixing the syntax renders it.
    await test.step('MP-162 step 3: a broken diagram shows a readable error and recovers', async () => {
      await files.openFile(BROKEN)
      const failure = files.overlay.getByText(RENDER_FAILURE).first()
      await expect(failure).toBeVisible({ timeout: 30_000 })
      await expect(failure).toContainText(/parse error/i)
      await expect(files.fileTab(BROKEN)).toHaveAttribute('aria-selected', 'true')
      await expect(editToggle()).toBeVisible()
      await screenshot('MP-162 broken.mmd reports its parse error')
      await editToggle().click()
      const editor = files.overlay.getByRole('textbox', { name: BROKEN, exact: true })
      await expect(editor).toContainText('MP162 Broken end')
      const line = editor.locator('[data-line]').filter({ hasText: 'MP162 Broken end' })
      await expect(line).toHaveCount(1)
      await line.click()
      await expect(editor).toBeFocused()
      await editor.press('End')
      await editor.pressSequentially(']')
      await editor.press('ControlOrMeta+s')
      await expect
        .poll(async () => (await readFile(join(app.paths.workspace, BROKEN), 'utf8')).replace(/\r\n/g, '\n'))
        .toBe(`flowchart LR\n${BROKEN_LINE}]\n`)
      await previewToggle().click()
      const host = files.overlay.locator('.mermaid')
      await expect
        .poll(async () => ((await diagramPresent(host)) ? (await readDiagram(host)).text : ''), { timeout: 30_000 })
        .toContain('MP162 Broken end')
      await expect(files.overlay.getByText(RENDER_FAILURE)).toHaveCount(0)
      await screenshot('MP-162 broken.mmd renders after the syntax fix')
    })

    // 4) big.mermaid: the renderer stays off the main thread, so tabs, the tree and frames keep going.
    await test.step('MP-162 step 4: a 220-node diagram renders without freezing the workbench', async () => {
      await files.showTree()
      await files.tree.getByRole('treeitem', { name: BIG, exact: true }).waitFor()
      const sampler = await startFrameSampler(page)
      try {
        await files.tree.getByRole('treeitem', { name: BIG, exact: true }).click()
        await expect(files.fileTab(BIG)).toHaveAttribute('aria-selected', 'true')
        // While the worker lays the graph out, the open tabs and the file tree keep taking input.
        await files.activateTab(DIAGRAM)
        await files.activateTab(BIG)
        await files.showTree()
        expect(
          (await scrollOffsets(files.tree)).count,
          'The filler files make the file tree scrollable'
        ).toBeGreaterThan(0)
        await files.tree.hover()
        await page.mouse.wheel(0, 600)
        await expect.poll(async () => (await scrollOffsets(files.tree)).max).toBeGreaterThan(0)
        await files.showFile()
        const host = files.overlay.locator('.mermaid')
        const refused = async () => (await files.overlay.getByText(RENDER_FAILURE).count()) > 0
        await expect.poll(async () => (await refused()) || (await diagramPresent(host)), { timeout: 30_000 }).toBe(true)
        const big = await readDiagram(host)
        if (await refused()) {
          await expect(files.overlay.getByText(RENDER_FAILURE).first()).toBeVisible()
          attachMetrics('MP-162 big.mermaid outcome', { outcome: 'refused' })
        } else {
          expect(big.present).toBe(true)
          expect(big.nodes).toBe(BIG_LAYERS * BIG_NODES_PER_LAYER)
          expect(big.text).toContain(`MP162 layer ${BIG_LAYERS - 1} node ${BIG_NODES_PER_LAYER - 1}`)
          expect(big.scale).toBeLessThan(1)
          expect(big.nodesRect?.width).toBeLessThanOrEqual(big.hostRect.width)
          expect(big.nodesRect?.height).toBeLessThanOrEqual(big.hostRect.height)
          attachMetrics('MP-162 big.mermaid outcome', { outcome: 'diagram', nodes: big.nodes, scale: big.scale })
        }
      } finally {
        const metrics = await stopFrameSampler(sampler)
        attachMetrics('MP-162 big.mermaid frame timing', { metrics })
        expect(metrics.frames).toBeGreaterThan(10)
        expect(metrics.maxGapMs, JSON.stringify(metrics)).toBeLessThan(MAX_FRAME_GAP_MS)
      }
      await screenshot('MP-162 big.mermaid rendered while the workbench stayed responsive')
    })

    // 5) A chat mermaid block renders while typing and scrolling stay live, and follows the theme and font.
    await test.step('MP-162 step 5: a chat mermaid block renders responsively and follows the theme', async () => {
      const provider = await page.evaluate(
        ({ providerId, baseUrl }) =>
          window.api.dataApi.request({
            id: `${providerId}-create`,
            method: 'POST',
            path: '/providers',
            body: {
              providerId,
              name: 'MP-162 mermaid mock',
              defaultChatEndpoint: 'openai-chat-completions',
              endpointConfigs: { 'openai-chat-completions': { baseUrl } },
              apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
            }
          }),
        { providerId, baseUrl: server.baseUrl }
      )
      expect(provider.status).toBe(201)
      const enabled = await page.evaluate(
        (providerId) =>
          window.api.dataApi.request({
            id: `${providerId}-enable`,
            method: 'PATCH',
            path: `/providers/${providerId}`,
            body: { isEnabled: true }
          }),
        providerId
      )
      expect(enabled.status).toBe(200)
      const models = await page.evaluate(
        ({ providerId, modelId }) =>
          window.api.dataApi.request({
            id: `${providerId}-model`,
            method: 'POST',
            path: '/models',
            body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
          }),
        { providerId, modelId: server.modelId }
      )
      expect(models.status).toBe(201)
      const assistant = await page.evaluate(
        ({ name, modelId }) =>
          window.api.dataApi.request({
            id: 'mp162-assistant',
            method: 'POST',
            path: '/assistants',
            body: { name, modelId }
          }),
        { name: assistantName, modelId: createUniqueModelId(providerId, server.modelId) }
      )
      expect(assistant.status).toBe(201)
      assistantId = AssistantSchema.parse(assistant.data).id
      const topic = await page.evaluate(
        ({ name, assistantId }) =>
          window.api.dataApi.request({
            id: 'mp162-topic',
            method: 'POST',
            path: '/topics',
            body: { name, assistantId }
          }),
        { name: topicName, assistantId }
      )
      expect(topic.status).toBe(201)
      TopicSchema.parse(topic.data)
      await page.reload()
      const openTopic = async () => {
        await selectSidebarApp(page, 'Chat')
        const chat = page.locator('[data-ui~="chat.view"]:visible')
        if (!(await chat.locator('[data-ui~="chat.topic-list"]:visible').isVisible())) {
          await chat.getByRole('button', { name: 'Show Sidebar', exact: true }).click()
        }
        const assistantRow = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
        await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), assistantRow)
        await expect(assistantRow).toBeVisible({ timeout: 30_000 })
        await assistantRow.hover()
        const expand = assistantRow.getByRole('button', { name: 'Expand', exact: true })
        if (await expand.isVisible().catch(() => false)) await expand.click()
        await chat.getByTestId('topic-list-row').filter({ hasText: topicName }).click()
        await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)
      }
      await openTopic()
      const chat = page.locator('[data-ui~="chat.view"]:visible')
      const composer = chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
      const list = page.locator('[data-message-virtual-list-scroller]:visible')
      const prompt = 'Output one Mermaid flowchart with two nodes in a single mermaid code block.'
      const reply = [
        'MP162 chat fixture.',
        '',
        paragraphs('MP162 chat', 8),
        '',
        '```mermaid',
        'flowchart LR',
        '  A[MP162 Chat start] --> B[MP162_CHAT_NODE]',
        '```',
        '',
        paragraphs('MP162 chat tail', 8)
      ].join('\n')
      const sampler = await startFrameSampler(page)
      try {
        const [messageId] = await Promise.all([
          sendChatMarker(page, prompt, 'MP162 chat fixture.'),
          (async () => {
            const request = await server.nextRequest()
            expect(request.body.model).toBe(server.modelId)
            expect(request.body.messages).toContainEqual(expect.objectContaining({ role: 'user', content: prompt }))
            request.complete(reply)
          })()
        ])
        // The worker renders the diagram: the composer and the message list keep taking input meanwhile.
        await composer.fill('MP162 typing while the diagram renders')
        await expect(composer).toContainText('MP162 typing while the diagram renders')
        await composer.fill('')
        // Hover prose rather than the diagram: the preview zooms on wheel, the list must scroll instead.
        await page
          .getByText(/^MP162 chat tail context 8\./)
          .first()
          .hover()
        await page.mouse.wheel(0, 4000)
        const bottom = await list.evaluate((element) => element.scrollTop)
        expect(bottom, 'The reply overflows the message list').toBeGreaterThan(0)
        await page.mouse.wheel(0, -300)
        await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeLessThan(bottom)
        const block = page.locator(`[data-message-id="${messageId}"] [data-ui~="part:code-block"]`)
        await expect(block).toHaveCount(1)
        await expect(block.locator('.mermaid')).toHaveCount(1)
        const host = block.locator('.mermaid')
        await expect.poll(() => diagramPresent(host), { timeout: 30_000 }).toBe(true)
        expect((await readDiagram(host)).text).toContain('MP162_CHAT_NODE')
        await screenshot('MP-162 chat mermaid block rendered')
      } finally {
        const metrics = await stopFrameSampler(sampler)
        attachMetrics('MP-162 chat block frame timing', { metrics })
        expect(metrics.frames).toBeGreaterThan(10)
        expect(metrics.maxGapMs, JSON.stringify(metrics)).toBeLessThan(MAX_FRAME_GAP_MS)
      }

      const themeButton = (mode: 'light' | 'dark') =>
        page
          .locator('#setting-appearance-theme-mode')
          .getByRole('button', { name: en[`settings.theme.${mode}`], exact: true })
      const setTheme = async (mode: 'light' | 'dark') => {
        await openSettingsSection(page, en['settings.appearance.title'])
        await themeButton(mode).click()
        await expect.poll(() => page.evaluate(() => window.api.preference.get('ui.theme_mode'))).toBe(mode)
        await expect(themeButton(mode)).toHaveAttribute('aria-pressed', 'true')
        await closeSettings(page)
        await openTopic()
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${mode}\\b`))
      }
      const chatDiagram = async () => {
        const host = page.locator(`[data-ui~="chat.message"]:visible [data-ui~="part:code-block"] .mermaid`)
        await expect(host).toHaveCount(1)
        await expect.poll(() => diagramPresent(host), { timeout: 30_000 }).toBe(true)
        return readDiagram(host)
      }
      await setTheme('light')
      const light = await chatDiagram()
      expect(luminance(light.fill ?? '')).toBeGreaterThan(128)
      // Font availability differs per platform, so pick from the installed catalog instead of assuming one font.
      const installedFonts = await page.evaluate(async () => {
        const result = (await window.api.ipcApi.request('system.get_fonts')) as
          | { ok: true; data: string[] }
          | { ok: false; error: unknown }
        if (!result.ok) throw new Error(JSON.stringify(result.error))
        return result.data
      })
      const bodyFont = installedFonts.find((name) => /^Arial$/i.test(name))
      await openSettingsSection(page, en['settings.appearance.title'])
      if (bodyFont) {
        const input = page.locator('#setting-appearance-font-global').getByRole('combobox')
        await input.click()
        await input.fill(bodyFont)
        await page.getByRole('option', { name: bodyFont, exact: true }).filter({ visible: true }).click()
        await expect(input).toHaveValue(bodyFont)
        await expect(page.getByRole('option').filter({ visible: true })).toHaveCount(0)
      } else {
        testInfo.annotations.push({
          type: 'uncovered',
          description:
            'Arial is not installed on this platform, so the font change was not exercised; the diagram still had to match the body font.'
        })
      }
      await themeButton('dark').click()
      await expect.poll(() => page.evaluate(() => window.api.preference.get('ui.theme_mode'))).toBe('dark')
      await closeSettings(page)
      await openTopic()
      await expect(page.locator('html')).toHaveClass(/\bdark\b/)
      const dark = await chatDiagram()
      expect(dark.text).toContain('MP162_CHAT_NODE')
      expect(dark.fill).not.toBe(light.fill)
      expect(luminance(dark.fill ?? '')).toBeLessThan(luminance(light.fill ?? ''))
      expect(dark.textColor).not.toBe(light.textColor)
      expect(dark.font, 'diagram typography follows the body font').toBe(dark.bodyFont)
      expect(dark.fontSize).toBe(dark.bodyFontSize)
      if (bodyFont) expect(dark.font).toContain(bodyFont)
      expect(dark.hostBackground, 'no white card behind the diagram').toBe('rgba(0, 0, 0, 0)')
      expect(dark.filteredElements).toBe(0)
      expect(dark.nodeFilter).toBe('none')
      attachMetrics('MP-162 chat diagram theme', {
        light: { fill: light.fill, text: light.textColor, font: light.font },
        dark: { fill: dark.fill, text: dark.textColor, font: dark.font }
      })
      await screenshot('MP-162 chat mermaid block follows the dark theme')
    })

    // 6) A note mermaid block renders in the live preview without blocking it, and updates from its source.
    await test.step('MP-162 step 6: a note mermaid block renders without blocking the live preview', async () => {
      await selectSidebarApp(page, 'Notes')
      const notes = page.locator('[data-ui~="notes.view"]:visible')
      // The live preview's editable surface is TipTap's .ProseMirror. `.rich-editor-content` only wraps it in a
      // ScrollArea, and the viewport of that ScrollArea is the element that scrolls the note.
      const editor = notes.locator('[data-ui~="notes.editor"][data-file-edit]')
      const content = editor.locator('[contenteditable="true"]')
      const scroller = editor.locator('.rich-editor-content [data-slot="scroll-area-viewport"]')
      const wrapper = editor.locator('.code-block-wrapper').first()
      const tools = wrapper.locator('.code-block-header')
      const host = wrapper.locator('.mermaid')
      const sampler = await startFrameSampler(page)
      try {
        await notes.getByRole('treeitem', { name: NOTE_NAME, exact: true }).click()
        await expect(content).toBeVisible()
        await expect(content).toContainText('MP162 note paragraph 1')
        // The worker renders the diagram: the live preview keeps scrolling and taking text meanwhile.
        // Hover one paragraph: the surface is taller than the viewport, so its centre can be scrolled out of view.
        await content.getByText(/^MP162 note paragraph 1:/).hover()
        await page.mouse.wheel(0, 600)
        await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
        await content.getByText('MP162 trailing paragraph 10.', { exact: true }).click()
        await page.keyboard.press('End')
        await page.keyboard.type(' MP162 typed while the diagram renders')
        await expect(content).toContainText('MP162 typed while the diagram renders')
        await expect.poll(() => diagramPresent(host), { timeout: 30_000 }).toBe(true)
        expect((await readDiagram(host)).text).toContain(NOTE_LABEL)
        await expect.poll(() => readFile(notePath, 'utf8')).toContain('MP162 typed while the diagram renders')
      } finally {
        const metrics = await stopFrameSampler(sampler)
        attachMetrics('MP-162 note block frame timing', { metrics })
        expect(metrics.frames).toBeGreaterThan(10)
        expect(metrics.maxGapMs, JSON.stringify(metrics)).toBeLessThan(MAX_FRAME_GAP_MS)
      }
      // The block's own toggle exposes the source; a saved change re-renders the diagram.
      await tools.getByRole('button', { name: en['code_block.edit.label'], exact: true }).click()
      const source = wrapper.locator('pre.language-mermaid')
      await expect(source).toBeVisible()
      await expect(source).toContainText(NOTE_LABEL)
      await expect(host).toHaveCount(0)
      await replaceLineTail(page, source, `B{${NOTE_LABEL}}`, `${NOTE_LABEL}}`, `${NOTE_LABEL_UPDATED}}`)
      await expect(source).toContainText(NOTE_LABEL_UPDATED)
      await expect(source).not.toContainText(NOTE_LABEL)
      await tools.getByRole('button', { name: en['preview.label'], exact: true }).click()
      await expect
        .poll(async () => ((await diagramPresent(host)) ? (await readDiagram(host)).text : ''), { timeout: 30_000 })
        .toContain(NOTE_LABEL_UPDATED)
      expect((await readDiagram(host)).text).not.toContain(NOTE_LABEL)
      await expect.poll(() => readFile(notePath, 'utf8')).toContain(NOTE_LABEL_UPDATED)
      expect(await readFile(notePath, 'utf8')).not.toContain(NOTE_LABEL)
      await screenshot('MP-162 note diagram updated from its source')
    })

    // 7) A complete restart still previews the saved diagram.mmd as a diagram.
    await test.step('MP-162 step 7: diagram.mmd still previews as a diagram after a restart', async () => {
      const previousPid = app.record.electronPid
      page = await app.restart('authenticated')
      watchErrors()
      expect(app.record.electronPid).not.toBe(previousPid)
      await dismissOnboarding(page)
      await selectAgent(page, agentName)
      const restarted = await workbench()
      await restarted.openFile(DIAGRAM)
      const host = restarted.overlay.locator('.mermaid')
      await expect(restarted.overlay.locator('[contenteditable="true"], textarea')).toHaveCount(0)
      await expect.poll(() => diagramPresent(host), { timeout: 60_000 }).toBe(true)
      const state = await readDiagram(host)
      expect(state.text).toContain(UPDATED_LABEL)
      expect(state.hostBackground).toBe('rgba(0, 0, 0, 0)')
      await screenshot('MP-162 diagram.mmd still previews as a diagram after the restart')
    })
  } finally {
    await server.close()
    const cleanupErrors = await page
      .evaluate(
        async ({ assistantId, providerId, preferences: previous, name }) => {
          await window.api.preference.setMultiple({
            'ui.theme_mode': previous.theme,
            'ui.theme_user.font_family': previous.font,
            'topic.naming.enabled': previous.naming,
            'feature.notes.path': previous.notesPath,
            'feature.notes.default_view_mode': previous.view,
            'feature.notes.default_edit_mode': previous.edit
          })
          const failures: string[] = []
          if (assistantId) {
            const deleted = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
              assistantId,
              deleteTopics: true
            })) as IpcResult<{ deleted: boolean }>
            if (!deleted.ok || !deleted.data.deleted) failures.push(`Cannot delete case assistant ${assistantId}`)
            const removed = await window.api.dataApi.request({
              id: `${providerId}-delete`,
              method: 'DELETE',
              path: `/providers/${providerId}`
            })
            // DELETE /providers/:id answers 204 (ApiServer infers NO_CONTENT); 404 means an earlier cleanup removed it.
            if (removed.status !== 204 && removed.status !== 404)
              failures.push(`Cannot delete case provider ${providerId}: ${removed.status}`)
          }
          const agents = await window.api.dataApi.request({
            id: 'mp162-cleanup-agents',
            method: 'GET',
            path: '/agents',
            params: { limit: 500 }
          })
          if (agents.status !== 200) return [...failures, 'Cannot list case Agents for cleanup']
          for (const agent of (agents.data as { items: AgentEntity[] }).items.filter(({ name: n }) => n === name)) {
            const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
              agentId: agent.id,
              deleteSessions: true
            })) as IpcResult<{ deleted: boolean }>
            if (!deleted.ok || !deleted.data.deleted) failures.push(`Cannot delete case Agent ${agent.id}`)
          }
          return failures
        },
        { assistantId, providerId, preferences, name: agentName }
      )
      .catch((error: unknown) => [String(error)])
    await rm(notesDirectory, { recursive: true, force: true }).catch((error: unknown) =>
      cleanupErrors.push(String(error))
    )
    await Promise.all(FILLER_FILES.map((name) => rm(join(app.paths.workspace, name), { force: true }))).catch(
      (error: unknown) => cleanupErrors.push(String(error))
    )
    expect
      .soft(
        [...errors, ...cleanupErrors],
        'Case cleanup must leave no resources, preferences or renderer errors behind'
      )
      .toEqual([])
  }
}
