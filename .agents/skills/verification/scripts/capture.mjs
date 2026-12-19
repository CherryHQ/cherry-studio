/** Capture the running Cherry Studio renderer over CDP: list elements, run steps with stills or a recording, encode it, export a conversation or some of its messages. */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const USAGE = `Run from the repository root:
  capture.mjs doctor --port <cdp_port> --pid <electron_pid> --target <exact_main_url>
  capture.mjs describe --port <cdp_port> [--pid <electron_pid>] [--target <url_or_fragment>]
  capture.mjs run <steps.mjs> --port <cdp_port> --out <dir> [--pid <electron_pid>] [--target <url_or_fragment>] [--record] [--viewport <w>x<h>]
  capture.mjs encode <dir> <out.gif|out.mp4> [--crop <x>,<y>,<w>,<h>]
  capture.mjs conversation <name_or_id> <out.png> --port <cdp_port> [--messages=<n>,...] [--pid <electron_pid>] [--target <url_or_fragment>]`

const NO_FFMPEG = 'ffmpeg is not installed. Ask the user whether to install it, for example with `brew install ffmpeg`.'

function fail(message) {
  console.error(message)
  process.exit(1)
}

function hasFfmpeg() {
  return !spawnSync('ffmpeg', ['-version']).error
}

const isExactUrl = (target) => /^[a-z][a-z\d+.-]*:\/\//i.test(target)

async function verifyBrowserPid(browser, expectedPid) {
  const session = await browser.newBrowserCDPSession()
  let browserPid
  try {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo')
    browserPid = processInfo.find(({ type }) => type === 'browser')?.id
  } finally {
    await session.detach()
  }
  if (String(browserPid) !== expectedPid) fail(`Expected Electron PID ${expectedPid}, got ${browserPid ?? 'unknown'}.`)
}

async function connect(port, target, expectedPid) {
  const { chromium } = createRequire(join(process.cwd(), 'package.json'))('@playwright/test')
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  if (expectedPid) await verifyBrowserPid(browser, expectedPid)
  const pages = browser.contexts().flatMap((context) => context.pages())
  const exact = isExactUrl(target)
  const matches = pages.filter((page) => (exact ? page.url() === target : page.url().includes(target)))
  if (matches.length !== 1) fail(`Expected one page for ${target}, found ${matches.length}. Use the exact target URL.`)
  return matches[0]
}

async function doctor(page, port, pid) {
  const title = await page.title()
  if (title !== 'Cherry Studio' || !new URL(page.url()).pathname.endsWith('/windows/main/index.html')) {
    fail('Doctor requires the Cherry Studio main window.')
  }
  const onboarding = page.locator('[data-onboarding-language-select]:visible')
  const ready = page.locator('#app-sidebar:visible, [data-ui~="settings.view"]:visible')
  try {
    await onboarding.or(ready).first().waitFor({ timeout: 15_000 })
  } catch {
    fail('The main window did not reach visible onboarding or a usable app view.')
  }
  const state = (await onboarding.count()) > 0 ? 'onboarding' : 'ready'
  console.log(JSON.stringify({ pid: Number(pid), port: Number(port), url: page.url(), title, state }))
}

async function describe(page) {
  const lines = await page.evaluate(() => {
    const selector = 'button, a[href], input, textarea, select, [role], [tabindex], [contenteditable="true"]'
    const skippedRoles = new Set(['presentation', 'none', 'generic'])
    const ownName = (el) =>
      el.getAttribute('aria-label') ||
      el.textContent.trim() ||
      el.getAttribute('placeholder') ||
      el.getAttribute('title')
    const boxes = new Map()
    for (const el of document.querySelectorAll(selector)) {
      const box = el.getBoundingClientRect()
      const role = el.getAttribute('role') || el.tagName.toLowerCase()
      if (skippedRoles.has(role) || box.width < 2 || box.height < 2) continue
      // A `visibility: hidden` element keeps its box but never paints.
      if (!el.checkVisibility({ visibilityProperty: true })) continue
      if (box.bottom < 0 || box.top > innerHeight || box.right < 0 || box.left > innerWidth) continue
      // An icon-only wrapper takes its name from the labelled control inside, as Playwright's locators do.
      const name = (ownName(el) || el.querySelector('[aria-label]')?.getAttribute('aria-label') || '')
        .replace(/\s+/g, ' ')
        .slice(0, 48)
      const tabStop = el.tabIndex >= 0 && !el.disabled
      const state = [
        tabStop && 'tab stop',
        el === document.activeElement && 'focused',
        el.disabled && 'disabled',
        el.getAttribute('aria-roledescription')
      ].filter(Boolean)
      const geometry = `${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}`
      const line = `${role.padEnd(12)} ${JSON.stringify(name).padEnd(50)} ${geometry}${state.length ? ` (${state.join(', ')})` : ''}`
      boxes.set(geometry, [...(boxes.get(geometry) ?? []), { name, tabStop, line }])
    }
    // A control and its wrapper often share a box: keep every Tab stop, otherwise one named row.
    const rows = [...boxes.values()].flatMap((group) => {
      const stops = group.filter((row) => row.tabStop)
      return stops.length ? stops : [group.find((row) => row.name) ?? group[0]]
    })
    const head = `viewport ${innerWidth}x${innerHeight}, devicePixelRatio ${devicePixelRatio}, ${location.pathname}`
    return [head, ...rows.map((row) => row.line)]
  })
  console.log(lines.join('\n'))
}

// Overlays live in the page, take no clicks or focus, and stay hidden from assistive technology.
function installOverlays() {
  if (window.__captureUi) return
  const make = (style) => {
    const el = document.createElement('div')
    el.dataset.captureUi = ''
    el.setAttribute('aria-hidden', 'true')
    Object.assign(el.style, { position: 'fixed', zIndex: '2147483647', pointerEvents: 'none' }, style)
    document.body.append(el)
    return el
  }
  window.__captureUi = {
    badge(text, at) {
      this.badgeEl ??= make({
        background: 'rgba(0, 0, 0, 0.8)',
        color: '#fff',
        font: '600 14px ui-monospace, monospace',
        padding: '6px 10px',
        borderRadius: '6px'
      })
      // Clear the other corner's offsets, or the badge stretches between both.
      Object.assign(
        this.badgeEl.style,
        at
          ? { left: `${at.left}px`, top: `${at.top}px`, right: '', bottom: '' }
          : { left: '', top: '', right: '16px', bottom: '16px' }
      )
      this.badgeEl.textContent = text
    },
    followFocus() {
      const box = make({ border: '2px solid #e5484d', borderRadius: '4px' })
      const update = () => {
        if (!box.isConnected) return
        const el = document.activeElement
        const rect = el && el !== document.body ? el.getBoundingClientRect() : null
        box.style.display = rect ? 'block' : 'none'
        if (rect) {
          Object.assign(box.style, {
            left: `${rect.left - 3}px`,
            top: `${rect.top - 3}px`,
            width: `${rect.width + 6}px`,
            height: `${rect.height + 6}px`
          })
        }
        requestAnimationFrame(update)
      }
      update()
    },
    clear() {
      document.querySelectorAll('[data-capture-ui]').forEach((el) => el.remove())
      delete window.__captureUi
    }
  }
}

// Mounts the app's own off-screen export host, and takes the image before the save dialog opens.
async function renderConversation([target, positions]) {
  const [{ dataApiService }, { createPopup }, { exportService }] = await Promise.all([
    import('/data/DataApiService.ts'),
    import('/services/popup/index.ts'),
    import('/services/ExportService.ts')
  ])
  const find = async (path) => {
    const found = []
    let cursor
    do {
      const page = await dataApiService.get(path, { query: { limit: 200, cursor } })
      found.push(...page.items.filter(({ id, name }) => id === target || name === target))
      cursor = page.nextCursor
    } while (cursor)
    return found
  }
  const [topics, sessions] = await Promise.all([find('/topics'), find('/agent-sessions')])
  const ids = [...topics, ...sessions].map(({ id }) => id)
  if (ids.length !== 1) throw new Error(`Expected one conversation for ${target}, found ${ids.join(', ') || 'none'}.`)

  let host, props, request
  if (topics.length) {
    const [view, bus] = await Promise.all([
      import('/pages/home/messages/TopicImageCaptureHost.tsx'),
      import('/pages/home/messages/topicImageActionBus.ts')
    ])
    const topic = { ...topics[0], assistantId: topics[0].assistantId ?? undefined }
    host = view.default
    props = { topic }
    request = () => bus.requestTopicImageAction('export', topic, { emit: false })
  } else {
    const [view, bus, { getAgentModelFallbackSnapshot }] = await Promise.all([
      import('/pages/agents/messages/AgentSessionImageCaptureHost.tsx'),
      import('/pages/agents/messages/agentSessionImageActionBus.ts'),
      import('/utils/agent.ts')
    ])
    const session = sessions[0]
    const activeAgent = session.agentId ? await dataApiService.get(`/agents/${session.agentId}`) : undefined
    host = view.default
    props = { session, activeAgent, modelFallback: getAgentModelFallbackSnapshot(activeAgent) }
    request = () => bus.requestAgentSessionImageAction('export', session)
  }

  const capture = exportService.captureScrollableAsDataUrl
  const popup = createPopup(host)
  try {
    return await new Promise((done, failed) => {
      setTimeout(() => failed(new Error('The export did not finish in 60 s.')), 60_000)
      exportService.captureScrollableAsDataUrl = async function (ref, ...rest) {
        const messages = [...ref.current.querySelectorAll('.message')].filter((el) => el.offsetHeight)
        const chosen = positions.map((position) => messages.at(position > 0 ? position - 1 : position))
        if (chosen.includes(undefined)) {
          failed(new Error(`No message ${positions[chosen.indexOf(undefined)]}: there are ${messages.length}.`))
          return
        }
        if (chosen.length) {
          // This off-screen copy is thrown away. Hide each other message, and the spacing of its group.
          for (const el of messages) if (!chosen.includes(el)) el.closest('[data-message-id]').style.display = 'none'
          for (const group of ref.current.children) {
            if (!chosen.some((el) => group.contains(el))) group.style.display = 'none'
          }
        }
        await capture.call(this, ref, ...rest).then(done, failed)
      }
      // Without an image the export rejects after `done`, instead of asking where to save.
      request().promise.catch(failed)
      void popup.show(props)
    })
  } finally {
    delete exportService.captureScrollableAsDataUrl
    popup.hide()
  }
}

async function conversation(page, target, outFile, messages) {
  if (!outFile.endsWith('.png')) fail('The output must end in .png.')
  const positions = messages === undefined ? [] : messages.split(',').map(Number)
  if (!positions.every((position) => Number.isInteger(position) && position !== 0)) {
    fail('--messages takes positions such as 1,2: 1 is the first message, -1 the last.')
  }
  if (!/^https?:/.test(page.url())) fail('Exporting a conversation needs a development build.')
  const image = await page
    .evaluate(renderConversation, [target, positions])
    .catch((error) => fail(error.message.split('\n')[0]))
  const png = Buffer.from(image?.split(',')[1] ?? '', 'base64')
  if (png.length === 0) fail('The export is empty.')
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, png)
  console.log(`${outFile}: ${png.readUInt32BE(16)}x${png.readUInt32BE(20)}, ${png.length} bytes`)
}

async function run(page, stepsPath, out, record, viewport) {
  if (record && !hasFfmpeg()) fail(NO_FFMPEG)
  mkdirSync(out, { recursive: true })
  const session = await page.context().newCDPSession(page)
  if (viewport) {
    const [width, height] = viewport.split('x').map(Number)
    // page.setViewportSize would also force devicePixelRatio to 1; 0 keeps the screen's.
    await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false })
  }
  const shot = async (name, clip) => {
    const file = join(out, `${name}.png`)
    await page.screenshot({ path: file, clip })
    console.log(`still ${file}`)
  }
  const annotate = {
    badge: async (text, at) => {
      await page.evaluate(installOverlays)
      await page.evaluate(([t, a]) => window.__captureUi.badge(t, a), [text, at])
    },
    followFocus: async () => {
      await page.evaluate(installOverlays)
      await page.evaluate(() => window.__captureUi.followFocus())
    }
  }
  const clear = () => page.evaluate(() => window.__captureUi?.clear())
  const { default: steps } = await import(pathToFileURL(resolve(stepsPath)).href)

  if (!record) {
    try {
      await steps({ page, shot, annotate })
    } finally {
      await clear()
    }
    return
  }

  const frames = []
  session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const png = Buffer.from(data, 'base64')
    // The PNG header holds the width and height at bytes 16 and 20.
    const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`
    frames.push({ png, size, t: metadata.timestamp, cssWidth: metadata.deviceWidth })
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 })
  let end
  try {
    // Hold the opening and closing states on screen.
    await page.waitForTimeout(500)
    await steps({ page, shot, annotate })
    await page.waitForTimeout(1000)
  } finally {
    await session.send('Page.stopScreencast')
    end = Date.now() / 1000
    await clear()
  }
  if (frames.length === 0) fail('No frames arrived. Keep the window unminimized and on screen, then record again.')

  // A frame painted before a viewport change keeps the old size, which breaks GIF encoding.
  const last = frames.at(-1)
  const kept = frames.filter((frame) => frame.size === last.size)
  const dir = join(out, 'frames')
  mkdirSync(dir, { recursive: true })
  const list = []
  kept.forEach((frame, i) => {
    const name = `frame-${String(i).padStart(4, '0')}.png`
    writeFileSync(join(dir, name), frame.png)
    // Frames arrive only on repaint, so each lasts until the next one, and the last until the stop.
    const next = kept[i + 1]?.t ?? end
    // The concat demuxer resolves each name against the folder that holds frames.txt.
    list.push(`file '${name}'`, `duration ${(next - frame.t).toFixed(6)}`)
  })
  // The concat demuxer ignores the last duration unless the last file is listed again.
  list.push(list.at(-2))
  writeFileSync(join(dir, 'frames.txt'), list.join('\n'))
  const meta = {
    duration: end - kept[0].t,
    frames: kept.length,
    // Frame pixels per CSS pixel, for cropping.
    scale: last.png.readUInt32BE(16) / last.cssWidth
  }
  writeFileSync(join(out, 'recording.json'), JSON.stringify(meta, null, 2))
  const dropped = frames.length - kept.length
  console.log(
    `recording ${meta.frames} frames, ${meta.duration.toFixed(2)} s${dropped ? `, dropped ${dropped} of another size` : ''}`
  )
  console.log(`first frame ${join(dir, 'frame-0000.png')}`)
  console.log(`last frame ${join(dir, `frame-${String(kept.length - 1).padStart(4, '0')}.png`)}`)
}

function encode(dir, outFile, crop) {
  if (!hasFfmpeg()) fail(NO_FFMPEG)
  const gif = outFile.endsWith('.gif')
  if (!gif && !outFile.endsWith('.mp4')) fail('The output must end in .gif or .mp4.')
  const meta = JSON.parse(readFileSync(join(dir, 'recording.json'), 'utf8'))
  const filters = []
  if (crop) {
    const [x, y, w, h] = crop.split(',').map((v) => Math.round(Number(v) * meta.scale))
    filters.push(`crop=${w}:${h}:${x}:${y}`)
  }
  filters.push(
    ...(gif
      ? ['fps=12', 'split[a][b];[a]palettegen[p];[b][p]paletteuse']
      : ['fps=30', 'format=yuv420p', 'scale=trunc(iw/2)*2:trunc(ih/2)*2'])
  )
  const input = ['-f', 'concat', '-safe', '0', '-i', join(dir, 'frames', 'frames.txt')]
  // Without -t, the repeated last frame adds about a second.
  const args = ['-loglevel', 'error', '-y', ...input, '-t', meta.duration.toFixed(3), '-vf', filters.join(',')]
  if (!gif) args.push('-c:v', 'libx264', '-movflags', '+faststart')
  if (spawnSync('ffmpeg', [...args, outFile], { stdio: 'inherit' }).status !== 0) fail('ffmpeg failed.')
  const probe = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration,size:stream=width,height', '-of', 'csv=p=0', outFile],
    { encoding: 'utf8' }
  )
  const [size, format] = probe.stdout.trim().split('\n')
  const [duration, bytes] = format.split(',')
  const recorded = meta.duration.toFixed(2)
  console.log(
    `${outFile}: ${size.replace(',', 'x')}, ${Number(duration).toFixed(2)} s of ${recorded} s recorded, ${bytes} bytes`
  )
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    pid: { type: 'string' },
    target: { type: 'string', default: '/windows/main/index.html' },
    out: { type: 'string' },
    record: { type: 'boolean', default: false },
    viewport: { type: 'string' },
    crop: { type: 'string' },
    messages: { type: 'string' }
  }
})
const [command, ...rest] = positionals

if (command === 'doctor' && values.port && values.pid && isExactUrl(values.target)) {
  await doctor(await connect(values.port, values.target, values.pid), values.port, values.pid)
} else if (command === 'describe' && values.port) {
  await describe(await connect(values.port, values.target, values.pid))
} else if (command === 'run' && values.port && values.out && rest.length === 1) {
  await run(await connect(values.port, values.target, values.pid), rest[0], values.out, values.record, values.viewport)
} else if (command === 'conversation' && values.port && rest.length === 2) {
  await conversation(await connect(values.port, values.target, values.pid), rest[0], rest[1], values.messages)
} else if (command === 'encode' && rest.length === 2) {
  encode(rest[0], rest[1], values.crop)
} else {
  fail(USAGE)
}
// Exit instead of closing the browser, which belongs to the running app.
process.exit(0)
