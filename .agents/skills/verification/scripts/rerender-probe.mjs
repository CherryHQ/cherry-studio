/**
 * Observe renderer re-render stability over CDP on a running Cherry Studio Electron instance.
 * Measures DOM mutations, target geometry/compact flips, transient banner flashes, focus retention,
 * layout shifts, frame gaps, CDP Performance metric deltas, and React fiber commits without app edits.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const USAGE = `Run from the repository root:
  rerender-probe.mjs --port <cdp_port> [--pid <electron_pid>] [--target <url_or_fragment>]
                     [--selector <css>] [--ignore-leaf <css>] [--focus-selector <css>]
                     [--banner-selector <css>] [--watch-fibers <name1,name2,...>]
                     [--duration <ms>] [--steps <scenario.mjs>] [--out <report.json>]`

export const DEFAULT_CONFIG = {
  target: '/windows/main/index.html',
  selector: '[data-composer-inputbar]',
  ignoreLeaf: '[role="meter"], [data-slot="context-usage"]',
  focusSelector: '.composer-tiptap',
  bannerSelector: '[role="alert"], [role="status"], [data-slot="alert"]',
  watchFibers: [
    'ChatComposerSlot',
    'ChatPlacementComposer',
    'ChatComposerInner',
    'AgentComposerSlot',
    'AgentComposerInner',
    'ComposerSurfaceRuntime'
  ],
  durationMs: 5_000
}

const CDP_CUMULATIVE_METRICS = [
  'TaskDuration',
  'ScriptDuration',
  'LayoutDuration',
  'LayoutCount',
  'RecalcStyleDuration',
  'RecalcStyleCount'
]

export function parseProbeCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string' },
      pid: { type: 'string' },
      target: { type: 'string' },
      selector: { type: 'string' },
      'ignore-leaf': { type: 'string' },
      'focus-selector': { type: 'string' },
      'banner-selector': { type: 'string' },
      'watch-fibers': { type: 'string' },
      duration: { type: 'string' },
      steps: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    },
    strict: true
  })

  if (values.help) return { help: true }
  if (!values.port || !/^\d+$/u.test(values.port)) {
    throw new Error(`Missing or invalid --port.\n${USAGE}`)
  }

  const durationMs = values.duration === undefined ? DEFAULT_CONFIG.durationMs : Number(values.duration)
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new Error(`Invalid --duration "${values.duration}": expected a non-negative number of milliseconds.`)
  }

  const watchFibers =
    values['watch-fibers'] !== undefined
      ? values['watch-fibers']
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : DEFAULT_CONFIG.watchFibers

  return {
    help: false,
    port: Number(values.port),
    pid: values.pid,
    target: values.target ?? DEFAULT_CONFIG.target,
    selector: values.selector ?? DEFAULT_CONFIG.selector,
    ignoreLeaf: values['ignore-leaf'] ?? DEFAULT_CONFIG.ignoreLeaf,
    focusSelector: values['focus-selector'] ?? DEFAULT_CONFIG.focusSelector,
    bannerSelector: values['banner-selector'] ?? DEFAULT_CONFIG.bannerSelector,
    watchFibers,
    durationMs,
    stepsPath: values.steps ? resolve(values.steps) : undefined,
    outPath: values.out ? resolve(values.out) : undefined
  }
}

export function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[index].toFixed(2))
}

export function computeCdpMetricDeltas(beforeMetrics, afterMetrics) {
  const before = Object.fromEntries(beforeMetrics.map(({ name, value }) => [name, value]))
  const after = Object.fromEntries(afterMetrics.map(({ name, value }) => [name, value]))
  const deltas = {}
  for (const name of CDP_CUMULATIVE_METRICS) {
    if (typeof before[name] === 'number' && typeof after[name] === 'number') {
      deltas[name] = Number((after[name] - before[name]).toFixed(4))
    }
  }
  return deltas
}

export function summarizeProbeResult({ raw, cdpDeltas, config, elapsedMs }) {
  const gaps = raw.frameGapsMs ?? []
  const droppedOver24ms = gaps.filter((gap) => gap > 24).length
  const maxFrameGapMs = gaps.length ? Number(Math.max(...gaps).toFixed(2)) : 0
  const p95FrameGapMs = percentile(gaps, 95)

  return {
    selector: config.selector,
    targetFound: raw.targetFound,
    elapsedMs: Math.round(elapsedMs),
    domMutations: raw.domMutations,
    geometry: raw.geometry,
    compactFlips: raw.compactFlips,
    bannerFlashes: raw.bannerFlashes,
    focusStability: raw.focusStability,
    layoutShifts: raw.layoutShifts,
    longTasks: raw.longTasks,
    frames: {
      count: gaps.length,
      droppedOver24ms,
      maxFrameGapMs,
      p95FrameGapMs
    },
    reactCommits: raw.reactCommits,
    cdpPerformanceDeltas: cdpDeltas
  }
}

/** Injected into the renderer window; cleans up completely when `__cherryRerenderProbe.stop()` runs. */
function installBrowserProbe(config) {
  if (window.__cherryRerenderProbe) {
    window.__cherryRerenderProbe.stop()
  }

  const pickVisible = (sel) => {
    if (!sel) return null
    const all = [...document.querySelectorAll(sel)]
    return (
      all.find((el) =>
        typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.getBoundingClientRect().width > 0
      ) ??
      all[0] ??
      null
    )
  }
  const target = pickVisible(config.selector)
  const focusEl = pickVisible(config.focusSelector)
  const watchSet = new Set(config.watchFibers || [])
  const cleanups = []

  const state = {
    targetFound: Boolean(target),
    domMutations: {
      total: 0,
      childList: 0,
      attributes: 0,
      characterData: 0,
      outsideIgnoredLeaf: 0,
      samples: []
    },
    geometry: {
      heightChanges: 0,
      topChanges: 0,
      widthChanges: 0,
      maxHeightDeltaPx: 0,
      maxTopDeltaPx: 0,
      initialRect: null,
      finalRect: null
    },
    compactFlips: 0,
    bannerFlashes: 0,
    focusStability: {
      tracked: Boolean(focusEl),
      initiallyFocused: Boolean(
        focusEl && (document.activeElement === focusEl || focusEl.contains(document.activeElement))
      ),
      nodeReplaced: false,
      focusLostCount: 0
    },
    layoutShifts: { count: 0, totalScore: 0 },
    longTasks: { count: 0, maxDurationMs: 0 },
    frameGapsMs: [],
    reactCommits: {
      available: false,
      rootCommits: 0,
      fiberCommitsByName: Object.fromEntries([...watchSet].map((name) => [name, 0]))
    }
  }

  const isInsideIgnoredLeaf = (node) => {
    if (!config.ignoreLeaf || !node) return false
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement
    return Boolean(element && element.closest(config.ignoreLeaf))
  }

  const matchesBanner = (node) => {
    if (!config.bannerSelector || !node || node.nodeType !== Node.ELEMENT_NODE) return false
    return Boolean(node.matches(config.bannerSelector) || node.querySelector(config.bannerSelector))
  }

  if (target) {
    const readRect = () => {
      const r = target.getBoundingClientRect()
      return {
        top: Math.round(r.top * 10) / 10,
        height: Math.round(r.height * 10) / 10,
        width: Math.round(r.width * 10) / 10
      }
    }
    let lastRect = readRect()
    state.geometry.initialRect = lastRect
    state.geometry.finalRect = lastRect

    const recordRectIfChanged = () => {
      const next = readRect()
      state.geometry.finalRect = next
      const dh = Math.abs(next.height - lastRect.height)
      const dt = Math.abs(next.top - lastRect.top)
      const dw = Math.abs(next.width - lastRect.width)
      if (dh > 0.5) {
        state.geometry.heightChanges += 1
        state.geometry.maxHeightDeltaPx = Math.max(state.geometry.maxHeightDeltaPx, Number(dh.toFixed(1)))
      }
      if (dt > 0.5) {
        state.geometry.topChanges += 1
        state.geometry.maxTopDeltaPx = Math.max(state.geometry.maxTopDeltaPx, Number(dt.toFixed(1)))
      }
      if (dw > 0.5) state.geometry.widthChanges += 1
      lastRect = next
    }

    const resizeObserver = new ResizeObserver(recordRectIfChanged)
    resizeObserver.observe(target)
    cleanups.push(() => resizeObserver.disconnect())

    const mutationObserver = new MutationObserver((records) => {
      for (const record of records) {
        state.domMutations.total += 1
        if (record.type === 'childList') state.domMutations.childList += 1
        else if (record.type === 'attributes') state.domMutations.attributes += 1
        else if (record.type === 'characterData') state.domMutations.characterData += 1

        if (
          record.type === 'attributes' &&
          (record.attributeName === 'data-composer-presentation' || record.attributeName === 'data-composer-compact')
        ) {
          state.compactFlips += 1
        }
        if (record.type === 'childList') {
          for (const added of record.addedNodes) {
            if (matchesBanner(added)) state.bannerFlashes += 1
          }
        }
        if (!isInsideIgnoredLeaf(record.target)) {
          state.domMutations.outsideIgnoredLeaf += 1
          if (state.domMutations.samples.length < 10) {
            const el = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement
            state.domMutations.samples.push({
              type: record.type,
              attr: record.attributeName ?? null,
              tag: el ? el.tagName.toLowerCase() : '#text'
            })
          }
        }
      }
      recordRectIfChanged()
    })
    mutationObserver.observe(target, { childList: true, subtree: true, attributes: true, characterData: true })
    cleanups.push(() => mutationObserver.disconnect())

    let lastFrameAt = performance.now()
    let rafId = 0
    let wasFocused = state.focusStability.initiallyFocused
    const onFrame = (now) => {
      state.frameGapsMs.push(now - lastFrameAt)
      lastFrameAt = now
      recordRectIfChanged()
      if (focusEl) {
        if (!focusEl.isConnected) state.focusStability.nodeReplaced = true
        const isFocused = document.activeElement === focusEl || focusEl.contains(document.activeElement)
        if (wasFocused && !isFocused) state.focusStability.focusLostCount += 1
        wasFocused = isFocused
      }
      rafId = requestAnimationFrame(onFrame)
    }
    rafId = requestAnimationFrame(onFrame)
    cleanups.push(() => cancelAnimationFrame(rafId))
  }

  try {
    const clsObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) {
          state.layoutShifts.count += 1
          state.layoutShifts.totalScore = Number((state.layoutShifts.totalScore + entry.value).toFixed(4))
        }
      }
    })
    clsObserver.observe({ type: 'layout-shift', buffered: false })
    cleanups.push(() => clsObserver.disconnect())
  } catch {
    // Unsupported in this Chromium build.
  }

  try {
    const longTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.longTasks.count += 1
        state.longTasks.maxDurationMs = Math.max(state.longTasks.maxDurationMs, Number(entry.duration.toFixed(2)))
      }
    })
    longTaskObserver.observe({ type: 'longtask', buffered: false })
    cleanups.push(() => longTaskObserver.disconnect())
  } catch {
    // Unsupported in this Chromium build.
  }

  const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__
  if (hook && typeof hook.onCommitFiberRoot === 'function') {
    state.reactCommits.available = true
    const originalOnCommit = hook.onCommitFiberRoot
    const fiberName = (fiber) => {
      const type = fiber?.type
      if (!type) return undefined
      if (typeof type === 'string') return type
      return type.displayName || type.name || type.type?.displayName || type.type?.name
    }
    const prevFibersByRoot = new WeakMap()
    const snapshotRootFibers = (rootFiber) => {
      const fibers = new Set()
      const stack = [rootFiber]
      let visited = 0
      while (stack.length > 0 && visited < 20_000) {
        const fiber = stack.pop()
        if (!fiber) continue
        visited += 1
        fibers.add(fiber)
        if (fiber.sibling) stack.push(fiber.sibling)
        if (fiber.child) stack.push(fiber.child)
      }
      return fibers
    }
    // Seed current fiber references so untouched fibers in subsequent commits are never miscounted.
    if (typeof hook.getFiberRoots === 'function') {
      for (const rendererID of hook.renderers?.keys?.() ?? []) {
        for (const root of hook.getFiberRoots(rendererID) ?? []) {
          if (root?.current) prevFibersByRoot.set(root, snapshotRootFibers(root.current))
        }
      }
    }
    const walkUpdatedFibers = (root) => {
      const rootFiber = root?.current
      if (!rootFiber) return
      const prevFibers = prevFibersByRoot.get(root)
      const nextFibers = new Set()
      const stack = [rootFiber]
      let visited = 0
      while (stack.length > 0 && visited < 20_000) {
        const fiber = stack.pop()
        if (!fiber) continue
        visited += 1
        nextFibers.add(fiber)
        const name = fiberName(fiber)
        if (name && watchSet.has(name)) {
          // React double-buffers fibers and sets PerformedWork (1) only when the component actually rendered
          // (excluding React.memo bail-outs on the outer wrapper).
          const renderedThisCommit = (prevFibers ? !prevFibers.has(fiber) : true) && Boolean(fiber.flags & 1)
          if (renderedThisCommit) {
            state.reactCommits.fiberCommitsByName[name] = (state.reactCommits.fiberCommitsByName[name] ?? 0) + 1
          }
        }
        if (fiber.sibling) stack.push(fiber.sibling)
        if (fiber.child) stack.push(fiber.child)
      }
      prevFibersByRoot.set(root, nextFibers)
    }
    const wrappedOnCommitFiberRoot = function (rendererID, root, ...rest) {
      try {
        state.reactCommits.rootCommits += 1
        if (root?.current) walkUpdatedFibers(root)
      } catch {
        // Never break host React commits from a diagnostic hook.
      }
      return originalOnCommit.call(this, rendererID, root, ...rest)
    }
    hook.onCommitFiberRoot = wrappedOnCommitFiberRoot
    cleanups.push(() => {
      if (hook.onCommitFiberRoot === wrappedOnCommitFiberRoot) {
        hook.onCommitFiberRoot = originalOnCommit
      }
    })
  }

  const readSnapshot = () => ({
    targetFound: state.targetFound,
    domMutations: { ...state.domMutations, samples: [...state.domMutations.samples] },
    geometry: {
      ...state.geometry,
      initialRect: state.geometry.initialRect ? { ...state.geometry.initialRect } : null,
      finalRect: state.geometry.finalRect ? { ...state.geometry.finalRect } : null
    },
    compactFlips: state.compactFlips,
    bannerFlashes: state.bannerFlashes,
    focusStability: { ...state.focusStability },
    layoutShifts: { ...state.layoutShifts },
    longTasks: { ...state.longTasks },
    frameGapsMs: [...state.frameGapsMs],
    reactCommits: {
      ...state.reactCommits,
      fiberCommitsByName: { ...state.reactCommits.fiberCommitsByName }
    }
  })

  const api = {
    snapshot: readSnapshot,
    stop: () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // Best-effort teardown.
        }
      }
      delete window.__cherryRerenderProbe
      return readSnapshot()
    }
  }
  window.__cherryRerenderProbe = api
}

const isExactUrl = (target) => /^[a-z][a-z\d+.-]*:\/\//iu.test(target)

async function connectOverCdp(port, target, expectedPid) {
  const { chromium } = createRequire(join(process.cwd(), 'package.json'))('@playwright/test')
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  if (expectedPid) {
    const browserCdp = await browser.newBrowserCDPSession()
    try {
      const { processInfo } = await browserCdp.send('SystemInfo.getProcessInfo')
      const browserPid = processInfo.find(({ type }) => type === 'browser')?.id
      if (String(browserPid) !== expectedPid) {
        throw new Error(`Expected Electron PID ${expectedPid}, got ${browserPid ?? 'unknown'}.`)
      }
    } finally {
      await browserCdp.detach()
    }
  }
  const pages = browser.contexts().flatMap((context) => context.pages())
  const exact = isExactUrl(target)
  const matches = pages.filter((page) => (exact ? page.url() === target : page.url().includes(target)))
  if (matches.length !== 1) {
    throw new Error(`Expected one page matching ${target}, found ${matches.length}. Pass the exact --target URL.`)
  }
  return matches[0]
}

async function runCli() {
  const config = parseProbeCliArgs(process.argv.slice(2))
  if (config.help) {
    console.log(USAGE)
    return
  }

  const page = await connectOverCdp(config.port, config.target, config.pid)
  const cdp = await page.context().newCDPSession(page)
  const startedAt = Date.now()
  let raw
  let beforeMetrics = []
  let afterMetrics = []

  try {
    await cdp.send('Performance.enable')
    beforeMetrics = (await cdp.send('Performance.getMetrics')).metrics
    await page.evaluate(installBrowserProbe, config)

    if (config.stepsPath) {
      const mod = await import(pathToFileURL(config.stepsPath).href)
      if (typeof mod.default !== 'function') {
        throw new Error(`Steps module ${config.stepsPath} must default-export an async function.`)
      }
      await mod.default({
        page,
        sample: () => page.evaluate(() => window.__cherryRerenderProbe?.snapshot() ?? null)
      })
    } else {
      await page.waitForTimeout(config.durationMs)
    }

    raw = await page.evaluate(() => window.__cherryRerenderProbe?.stop() ?? null)
    afterMetrics = (await cdp.send('Performance.getMetrics')).metrics
  } finally {
    await page.evaluate(() => window.__cherryRerenderProbe?.stop()).catch(() => undefined)
    await cdp.detach().catch(() => undefined)
  }

  const report = summarizeProbeResult({
    raw,
    cdpDeltas: computeCdpMetricDeltas(beforeMetrics, afterMetrics),
    config,
    elapsedMs: Date.now() - startedAt
  })

  const serialized = `${JSON.stringify(report, null, 2)}\n`
  if (config.outPath) {
    mkdirSync(dirname(config.outPath), { recursive: true })
    writeFileSync(config.outPath, serialized)
  }
  process.stdout.write(serialized)
  // Playwright's CDP WebSocket keeps the event loop alive because we intentionally avoid browser.close().
  process.exit(0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
