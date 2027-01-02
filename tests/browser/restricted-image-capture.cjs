/** Real-Chrome regression probe. Run: CHROME_PATH=/usr/bin/google-chrome node tests/browser/restricted-image-capture.cjs */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { chromium } = require('@playwright/test')
const esbuild = require(require.resolve('esbuild', { paths: [path.dirname(require.resolve('vite'))] }))

const repo = path.resolve(__dirname, '../..')
const image = fs.readFileSync(path.join(repo, 'src/renderer/utils/image.ts'), 'utf8')
const view = fs.readFileSync(path.join(repo, 'src/renderer/components/chat/HtmlArtifactView.tsx'), 'utf8')
// Bundle the actual helper and actual component preparation, not test reimplementations.
const helper = image.slice(
  image.indexOf('export interface CaptureScrollableIframeOptions'),
  image.indexOf('export const captureScrollableIframeAsBlob')
)
const swapSettleStart = image.indexOf('const INLINE_SWAP_SETTLE_TIMEOUT_MS')
const waitForSwapSettleStart = image.indexOf('const waitForSwapSettle =')
assert.ok(swapSettleStart > 0 && waitForSwapSettleStart > 0)
const swapSettle =
  image.slice(swapSettleStart, image.indexOf('\n', swapSettleStart) + 1) +
  image.slice(waitForSwapSettleStart, image.indexOf('\n  })\n', waitForSwapSettleStart) + 6)
const start = view.indexOf('    const prepare = async () => {', view.indexOf('// Image export:'))
const preparation = view.slice(start, view.indexOf('    const onPrepare', start))
assert.ok(start > 0 && preparation.includes('restrictToLocalResources: true'))
const simpleFilterStart = image.indexOf('filter: (node: Node)', image.indexOf('export async function captureElement'))
const simpleFilter = image.slice(simpleFilterStart, image.indexOf('\n      })', simpleFilterStart))
assert.ok(simpleFilterStart > 0)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restricted-image-'))
const evidenceDir = process.env.EVIDENCE_DIR ? path.resolve(process.env.EVIDENCE_DIR) : tmp
fs.mkdirSync(evidenceDir, { recursive: true })
const bundle = path.join(tmp, 'probe.js')
const placeholder = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
esbuild.buildSync({
  stdin: {
    contents: `import * as library from 'html-to-image';
const loadHtmlToImage=async()=>library;
const logger={verbose(){},error(){}};
const TRANSPARENT_IMAGE_PLACEHOLDER=${JSON.stringify(placeholder)};
${swapSettle}
${helper}
window.probePopup=async(iframe)=>{
const iframeRef={current:iframe};
try{
const png=await captureScrollableIframeAsDataUrl(iframeRef,{restrictToLocalResources:true});
return {ok:Boolean(png),png};
}catch(e){return {ok:false,error:String(e)}}
};
window.probe=async(root,iframe,forceFailure,filterHidden)=>{
const iframeRef={current:iframe};
${preparation}
let restore;
const original=iframe.contentWindow.requestAnimationFrame;
if(forceFailure) iframe.contentWindow.requestAnimationFrame=()=>{throw new Error('forced capture failure')};
try {
restore=await prepare();
const HTML_ARTIFACT_ATTRIBUTE='data-html-artifact';
const simpleOptions={${simpleFilter}};
const canvas=await library.toCanvas(root,{fontEmbedCSS:'',...(filterHidden?{filter:n=>!(n instanceof HTMLElement)||getComputedStyle(n).display!=='none'}:simpleOptions)});
return {ok:true,png:canvas.toDataURL()};
}catch(e){return {ok:false,error:String(e)}}finally{restore?.();iframe.contentWindow.requestAnimationFrame=original;}
};`,
    resolveDir: repo,
    loader: 'ts'
  },
  bundle: true,
  format: 'iife',
  outfile: bundle
})

const isRed = ([r, g, b]) => r > 180 && g < 80 && b < 80
const isGreen = ([r, g, b]) => g > 130 && r < 70 && b < 110
const isBlue = ([r, g, b]) => b > 170 && r < 70 && g < 110

function savePng(dir, fileName, dataUrl) {
  const out = path.join(dir, fileName)
  fs.writeFileSync(out, Buffer.from(dataUrl.split(',')[1], 'base64'))
  return out
}

async function samplePixels(page, dataUrl, coords) {
  return page.evaluate(
    async ({ dataUrl, coords }) => {
      const img = new Image()
      await new Promise((resolve, reject) => {
        img.onload = resolve
        img.onerror = reject
        img.src = dataUrl
      })
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      return coords.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data))
    },
    { dataUrl, coords }
  )
}

async function setupScrollPage(
  browser,
  bodyHtml,
  rootStyle = 'width:400px;height:200px',
  iframeStyle = 'width:400px;height:200px;border:0',
  deviceScaleFactor = 1
) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor })
  await page.setContent(
    `<style>body{margin:0}#root{overflow:hidden}</style><main id="root" style="${rootStyle}"><iframe sandbox="allow-same-origin" style="${iframeStyle};display:block"></iframe></main>`
  )
  await page.addScriptTag({ path: bundle })
  await page.evaluate((html) => {
    document.querySelector('iframe').srcdoc =
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob: file:; style-src 'unsafe-inline'"><style>*{box-sizing:border-box}html,body{margin:0;padding:0;background:#fff;font-family:sans-serif}</style></head><body>${html}</body></html>`
  }, bodyHtml)
  await page.waitForTimeout(120)
  return page
}

async function runSrcsetCases(browser) {
  const svg = (color, size) =>
    `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${size}' height='${size}'%3E%3Cpath fill='${color}' d='M0,0H${size}V${size}H0z'/%3E%3C/svg%3E`.replaceAll(
      ' ',
      '%20'
    )
  const red = svg('red', 40)
  const blue = svg('blue', 80) // rendered at 40 CSS px when picked as the 2x candidate
  const cases = {
    'src only': `<img src="${red}">`,
    'srcset without descriptor': `<img srcset="${red}">`,
    'srcset 1x 2x': `<img srcset="${red} 1x,${blue} 2x">`,
    'src and srcset 1x 2x': `<img src="${red}" srcset="${red} 1x, ${blue} 2x">`,
    'srcset widths': `<img sizes="40px" srcset="${red} 40w, ${blue} 80w">`,
    'srcset 1x 2x lazy': `<img loading="lazy" srcset="${red} 1x, ${blue} 2x">`,
    'picture source': `<picture><source srcset="${red} 1x, ${blue} 2x"><img src="data:,"></picture>`,
    'svg foreignObject': `<svg width="100" height="40" style="display:block"><foreignObject width="100" height="40"><img srcset="${red} 1x, ${blue} 2x"></foreignObject></svg>`
  }
  for (const deviceScaleFactor of [1, 2])
    for (const [name, html] of Object.entries(cases)) {
      const label = `${name} @${deviceScaleFactor}x`
      const page = await setupScrollPage(browser, html, undefined, undefined, deviceScaleFactor)
      const live = () => page.evaluate(() => document.querySelector('iframe').contentDocument.body.innerHTML)
      const pickedBlue = await page.evaluate(() =>
        document.querySelector('iframe').contentDocument.querySelector('img').currentSrc.includes('blue')
      )
      const before = await live()
      const res = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
      assert.equal(res.ok, true, `${label}: export failed: ${res.error}`)
      savePng(evidenceDir, `srcset-${label.replaceAll(' ', '-')}.png`, res.png)
      const [inside, outside] = await samplePixels(
        page,
        res.png,
        [
          [20, 20],
          [60, 20]
        ].map((point) => point.map((value) => value * deviceScaleFactor))
      )
      const expected = pickedBlue ? isBlue : isRed
      assert.ok(expected(inside), `${label}: rendered image missing, got rgba(${inside.join(',')})`)
      assert.deepEqual(outside, [255, 255, 255, 255], `${label}: image exported larger than rendered`)
      assert.equal(await live(), before, `${label}: capture changed the preview`)
      console.log(`PASS srcset ${label}: rgba(${inside.join(',')})`)
      await page.close()
    }

  const wideBlue = svg('blue', 40)
  {
    const html = `<picture><source media="(min-width: 600px)" srcset="${wideBlue}"><img src="${red}"></picture>`
    const page = await setupScrollPage(
      browser,
      html,
      'width:700px;height:200px',
      'width:700px;height:200px;border:0',
      1
    )
    const live = () => page.evaluate(() => document.querySelector('iframe').contentDocument.body.innerHTML)
    const before = await live()
    const samples = {}
    for (const [state, width, expectedColor, predicate] of [
      ['wide', 700, 'blue', isBlue],
      ['narrow', 400, 'red', isRed],
      ['wide-again', 700, 'blue', isBlue]
    ]) {
      await page.evaluate((w) => {
        document.querySelector('#root').style.width = `${w}px`
        document.querySelector('iframe').style.width = `${w}px`
      }, width)
      await page.waitForFunction(
        (color) => document.querySelector('iframe').contentDocument.querySelector('img').currentSrc.includes(color),
        expectedColor
      )
      const res = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
      assert.equal(res.ok, true, `picture media ${state}: export failed: ${res.error}`)
      savePng(evidenceDir, `picture-media-${state}.png`, res.png)
      const [inside, outside] = await samplePixels(page, res.png, [
        [20, 20],
        [60, 20]
      ])
      assert.ok(predicate(inside), `picture media ${state}: expected ${expectedColor}, got rgba(${inside.join(',')})`)
      assert.deepEqual(outside, [255, 255, 255, 255], `picture media ${state}: image exported larger than rendered`)
      assert.equal(await live(), before, `picture media ${state}: capture changed the preview`)
      samples[state] = `rgba(${inside.join(',')})`
    }
    console.log(
      `PASS picture source media toggle: wide=${samples.wide} narrow=${samples.narrow} wide-again=${samples['wide-again']}`
    )
    await page.close()
  }

  {
    const html = `<picture><source media="(max-width: 599px)" srcset="${red}"><img src="${wideBlue}"></picture>`
    const page = await setupScrollPage(
      browser,
      html,
      'width:700px;height:200px',
      'width:700px;height:200px;border:0',
      1
    )
    const live = () => page.evaluate(() => document.querySelector('iframe').contentDocument.body.innerHTML)
    const before = await live()
    await page.waitForFunction(() =>
      document.querySelector('iframe').contentDocument.querySelector('img').currentSrc.includes('blue')
    )
    const res = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
    assert.equal(res.ok, true, `picture max-width wide: export failed: ${res.error}`)
    savePng(evidenceDir, 'picture-media-max-width-wide.png', res.png)
    const [inside, outside] = await samplePixels(page, res.png, [
      [20, 20],
      [60, 20]
    ])
    assert.ok(isBlue(inside), `picture max-width wide: expected blue, got rgba(${inside.join(',')})`)
    assert.deepEqual(outside, [255, 255, 255, 255], 'picture max-width wide: image exported larger than rendered')
    assert.equal(await live(), before, 'picture max-width wide: capture changed the preview')
    console.log(`PASS picture source max-width wide: rgba(${inside.join(',')})`)
    await page.close()
  }

  {
    const html = `<svg width="100" height="80" style="display:block"><foreignObject width="100" height="80"><picture><source media="(min-width: 600px)" srcset="https://example.com/wide.png"><img srcset="${red}"></picture></foreignObject></svg>`
    const page = await setupScrollPage(
      browser,
      html,
      'width:400px;height:200px',
      'width:400px;height:200px;border:0',
      1
    )
    const requests = []
    page.on('request', (req) => {
      if (!req.url().startsWith('data:')) requests.push(req.url())
    })
    await page.route('https://example.com/**', (route) => route.fulfill({ status: 404, body: '' }))
    const live = () => page.evaluate(() => document.querySelector('iframe').contentDocument.body.innerHTML)
    const before = await live()

    const popupRes = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
    assert.equal(popupRes.ok, true, `svg mixed picture srcset-only popup failed: ${popupRes.error}`)
    assert.ok(popupRes.png?.startsWith('data:image/png;base64,'), 'svg mixed picture srcset-only popup missing PNG')
    savePng(evidenceDir, 'svg-mixed-picture-srcset-only-popup.png', popupRes.png)
    assert.equal(await live(), before, 'svg mixed picture srcset-only popup changed the preview')

    const inlineRes = await page.evaluate(() =>
      window.probe(document.querySelector('#root'), document.querySelector('iframe'), false, true)
    )
    assert.equal(inlineRes.ok, true, `svg mixed picture srcset-only inline failed: ${inlineRes.error}`)
    assert.ok(inlineRes.png?.startsWith('data:image/png;base64,'), 'svg mixed picture srcset-only inline missing PNG')
    savePng(evidenceDir, 'svg-mixed-picture-srcset-only-inline.png', inlineRes.png)
    assert.equal(await live(), before, 'svg mixed picture srcset-only inline changed the preview')

    assert.deepEqual(requests, [], `svg mixed picture srcset-only made unexpected requests: ${requests.join(', ')}`)
    console.log('PASS svg foreignObject mixed picture srcset-only: popup & inline ok, 0 requests, DOM restored')
    await page.close()
  }

  {
    const html = `<picture><source media="(min-width: 600px)" srcset="https://example.com/wide.png"><img loading="lazy" srcset="${red}"></picture>`
    const page = await setupScrollPage(
      browser,
      html,
      'width:400px;height:200px',
      'width:400px;height:200px;border:0',
      1
    )
    const requests = []
    page.on('request', (req) => {
      if (!req.url().startsWith('data:')) requests.push(req.url())
    })
    const live = () => page.evaluate(() => document.querySelector('iframe').contentDocument.body.innerHTML)
    const loadingAttr = () =>
      page.evaluate(() => document.querySelector('iframe').contentDocument.querySelector('img').getAttribute('loading'))
    const before = await live()
    assert.equal(await loadingAttr(), 'lazy', 'excluded picture lazy: expected initial loading="lazy"')

    const res = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
    assert.equal(res.ok, true, `excluded picture lazy popup failed: ${res.error}`)
    assert.equal(await loadingAttr(), 'lazy', 'excluded picture lazy: capture mutated loading attribute')
    assert.equal(await live(), before, 'excluded picture lazy: capture changed the preview')
    assert.deepEqual(requests, [], `excluded picture lazy made unexpected requests: ${requests.join(', ')}`)
    console.log('PASS excluded picture loading="lazy": popup ok, 0 requests, loading="lazy" restored')
    await page.close()
  }
}

async function runScrollRegressionCases(browser) {
  const tableHtml = `
    <div style="height:30px;line-height:30px;padding:0 8px;background:#f1f5f9;font-size:12px">Weekly Report</div>
    <div id="table-wrap" style="height:100px;overflow-y:auto">
      <table style="width:100%;border-collapse:collapse;border-spacing:0">
        <tbody>
          <tr><td style="height:89px;padding:0;background:#dc2626;color:#fff">Week 1</td></tr>
          <tr><td style="height:100px;padding:0;background:#16a34a;color:#fff">Week 2</td></tr>
          <tr><td style="height:100px;padding:0;background:#2563eb;color:#fff">Week 3</td></tr>
        </tbody>
      </table>
    </div>`

  // 1. Unscrolled baseline (scrollTop = 0) — Popup & Inline
  {
    const page = await setupScrollPage(browser, tableHtml)
    const popupRes = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
    assert.equal(popupRes.ok, true, `unscrolled popup failed: ${popupRes.error}`)
    savePng(evidenceDir, 'scroll-table-unscrolled-popup.png', popupRes.png)
    const [p0] = await samplePixels(page, popupRes.png, [[120, 55]])
    assert.ok(isRed(p0), `unscrolled popup expected Week 1 red at (120,55), got rgba(${p0.join(',')})`)

    const inlineRes = await page.evaluate(() =>
      window.probe(document.querySelector('#root'), document.querySelector('iframe'), false, true)
    )
    assert.equal(inlineRes.ok, true, `unscrolled inline failed: ${inlineRes.error}`)
    savePng(evidenceDir, 'scroll-table-unscrolled-inline.png', inlineRes.png)
    const [i0] = await samplePixels(page, inlineRes.png, [[120, 55]])
    assert.ok(isRed(i0), `unscrolled inline expected Week 1 red at (120,55), got rgba(${i0.join(',')})`)
    console.log(`PASS scroll-table-unscrolled popup=rgba(${p0.join(',')}) inline=rgba(${i0.join(',')})`)
    await page.close()
  }

  // 2. Scrolled fixed-height table (scrollTop = 89) — Popup & Inline (twice consecutively)
  {
    const page = await setupScrollPage(browser, tableHtml)
    const beforeScroll = await page.evaluate(() => {
      const wrap = document.querySelector('iframe').contentDocument.querySelector('#table-wrap')
      wrap.scrollTop = 89
      return wrap.scrollTop
    })
    assert.equal(beforeScroll, 89, 'failed to set #table-wrap.scrollTop = 89')

    const popupRes = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
    assert.equal(popupRes.ok, true, `scrolled popup failed: ${popupRes.error}`)
    savePng(evidenceDir, 'scroll-table-week2-popup.png', popupRes.png)
    const [p1, p2] = await samplePixels(page, popupRes.png, [
      [120, 55],
      [120, 100]
    ])
    const afterPopupScroll = await page.evaluate(
      () => document.querySelector('iframe').contentDocument.querySelector('#table-wrap').scrollTop
    )
    assert.ok(
      isGreen(p1) && isGreen(p2),
      `scrolled popup expected Week 2 green at (120,55)/(120,100), got rgba(${p1.join(',')}) / rgba(${p2.join(',')})`
    )
    assert.equal(afterPopupScroll, 89, `popup capture changed scrollTop to ${afterPopupScroll}`)

    const inlineRes1 = await page.evaluate(() =>
      window.probe(document.querySelector('#root'), document.querySelector('iframe'), false, true)
    )
    assert.equal(inlineRes1.ok, true, `scrolled inline #1 failed: ${inlineRes1.error}`)
    savePng(evidenceDir, 'scroll-table-week2-inline.png', inlineRes1.png)
    const [i1, i2] = await samplePixels(page, inlineRes1.png, [
      [120, 55],
      [120, 100]
    ])
    const afterInlineScroll1 = await page.evaluate(
      () => document.querySelector('iframe').contentDocument.querySelector('#table-wrap').scrollTop
    )
    assert.ok(
      isGreen(i1) && isGreen(i2),
      `scrolled inline #1 expected Week 2 green at (120,55)/(120,100), got rgba(${i1.join(',')}) / rgba(${i2.join(',')})`
    )
    assert.equal(afterInlineScroll1, 89, `inline capture #1 reset scrollTop to ${afterInlineScroll1}`)

    const inlineRes2 = await page.evaluate(() =>
      window.probe(document.querySelector('#root'), document.querySelector('iframe'), false, true)
    )
    assert.equal(inlineRes2.ok, true, `scrolled inline #2 failed: ${inlineRes2.error}`)
    const [i3] = await samplePixels(page, inlineRes2.png, [[120, 55]])
    const afterInlineScroll2 = await page.evaluate(
      () => document.querySelector('iframe').contentDocument.querySelector('#table-wrap').scrollTop
    )
    assert.ok(isGreen(i3), `scrolled inline #2 expected Week 2 green at (120,55), got rgba(${i3.join(',')})`)
    assert.equal(afterInlineScroll2, 89, `inline capture #2 reset scrollTop to ${afterInlineScroll2}`)
    console.log(
      `PASS scroll-table-week2 popup=rgba(${p1.join(',')}) inline1=rgba(${i1.join(',')}) inline2=rgba(${i3.join(',')}) scrollTop=${afterInlineScroll2}`
    )
    await page.close()
  }

  // 3. Scrolled table with sticky header (scrollTop = 89) — Popup & Inline
  {
    const stickyHtml = `
      <div style="height:30px;line-height:30px;padding:0 8px;background:#f1f5f9;font-size:12px">Sticky Report</div>
      <div id="table-wrap" style="height:120px;overflow-y:auto">
        <table style="width:100%;border-collapse:collapse;border-spacing:0">
          <thead>
            <tr><th style="position:sticky;top:0;height:36px;padding:0;background:#1d4ed8;color:#fff;z-index:2">Header</th></tr>
          </thead>
          <tbody>
            <tr><td style="height:89px;padding:0;background:#dc2626;color:#fff">Week 1</td></tr>
            <tr><td style="height:100px;padding:0;background:#16a34a;color:#fff">Week 2</td></tr>
            <tr><td style="height:100px;padding:0;background:#d97706;color:#fff">Week 3</td></tr>
          </tbody>
        </table>
      </div>`
    const page = await setupScrollPage(browser, stickyHtml)
    await page.evaluate(() => {
      document.querySelector('iframe').contentDocument.querySelector('#table-wrap').scrollTop = 89
    })

    const popupRes = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
    assert.equal(popupRes.ok, true, `sticky popup failed: ${popupRes.error}`)
    savePng(evidenceDir, 'scroll-sticky-week2-popup.png', popupRes.png)
    const [ph, pb] = await samplePixels(page, popupRes.png, [
      [120, 48],
      [120, 100]
    ])
    assert.ok(isBlue(ph), `sticky popup expected blue header at (120,48), got rgba(${ph.join(',')})`)
    assert.ok(isGreen(pb), `sticky popup expected Week 2 green at (120,100), got rgba(${pb.join(',')})`)

    const inlineRes = await page.evaluate(() =>
      window.probe(document.querySelector('#root'), document.querySelector('iframe'), false, true)
    )
    assert.equal(inlineRes.ok, true, `sticky inline failed: ${inlineRes.error}`)
    savePng(evidenceDir, 'scroll-sticky-week2-inline.png', inlineRes.png)
    const [ih, ib] = await samplePixels(page, inlineRes.png, [
      [120, 48],
      [120, 100]
    ])
    const afterScroll = await page.evaluate(
      () => document.querySelector('iframe').contentDocument.querySelector('#table-wrap').scrollTop
    )
    assert.ok(isBlue(ih), `sticky inline expected blue header at (120,48), got rgba(${ih.join(',')})`)
    assert.ok(isGreen(ib), `sticky inline expected Week 2 green at (120,100), got rgba(${ib.join(',')})`)
    assert.equal(afterScroll, 89, `sticky capture changed scrollTop to ${afterScroll}`)
    console.log(
      `PASS scroll-sticky-week2 popup=(${ph.join(',')})/(${pb.join(',')}) inline=(${ih.join(',')})/(${ib.join(',')})`
    )
    await page.close()
  }

  // 4. Horizontal scroll (scrollLeft = 120) — Popup
  {
    const horizHtml = `
      <div id="h-wrap" style="width:240px;height:80px;overflow-x:auto;overflow-y:hidden">
        <div style="display:flex;width:480px;height:80px">
          <div style="width:120px;flex:none;background:#dc2626"></div>
          <div style="width:240px;flex:none;background:#16a34a"></div>
          <div style="width:120px;flex:none;background:#2563eb"></div>
        </div>
      </div>`
    const page = await setupScrollPage(
      browser,
      horizHtml,
      'width:300px;height:120px',
      'width:300px;height:120px;border:0'
    )
    await page.evaluate(() => {
      document.querySelector('iframe').contentDocument.querySelector('#h-wrap').scrollLeft = 120
    })
    const res = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
    assert.equal(res.ok, true, `horizontal popup failed: ${res.error}`)
    savePng(evidenceDir, 'scroll-horizontal-popup.png', res.png)
    const [px] = await samplePixels(page, res.png, [[40, 40]])
    const afterLeft = await page.evaluate(
      () => document.querySelector('iframe').contentDocument.querySelector('#h-wrap').scrollLeft
    )
    assert.ok(isGreen(px), `horizontal popup expected green at (40,40), got rgba(${px.join(',')})`)
    assert.equal(afterLeft, 120, `horizontal capture changed scrollLeft to ${afterLeft}`)
    console.log(`PASS scroll-horizontal popup=rgba(${px.join(',')}) scrollLeft=${afterLeft}`)
    await page.close()
  }

  // 5. Scrollable tbody (scrollTop = 89) — Popup
  {
    const tbodyHtml = `
      <table style="width:400px;border-collapse:collapse;border-spacing:0">
        <thead style="display:block">
          <tr style="display:block"><th style="display:block;width:400px;height:30px;padding:0;background:#1d4ed8;color:#fff">Header</th></tr>
        </thead>
        <tbody id="tbody-wrap" style="display:block;height:100px;overflow-y:auto">
          <tr style="display:block"><td style="display:block;width:400px;height:89px;padding:0;background:#dc2626">W1</td></tr>
          <tr style="display:block"><td style="display:block;width:400px;height:100px;padding:0;background:#16a34a">W2</td></tr>
        </tbody>
      </table>`
    const page = await setupScrollPage(browser, tbodyHtml)
    await page.evaluate(() => {
      document.querySelector('iframe').contentDocument.querySelector('#tbody-wrap').scrollTop = 89
    })
    const res = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
    assert.equal(res.ok, true, `tbody popup failed: ${res.error}`)
    savePng(evidenceDir, 'scroll-tbody-popup.png', res.png)
    const [th, tb] = await samplePixels(page, res.png, [
      [120, 15],
      [120, 70]
    ])
    const afterTop = await page.evaluate(
      () => document.querySelector('iframe').contentDocument.querySelector('#tbody-wrap').scrollTop
    )
    assert.ok(isBlue(th), `tbody popup expected blue header at (120,15), got rgba(${th.join(',')})`)
    assert.ok(isGreen(tb), `tbody popup expected green body at (120,70), got rgba(${tb.join(',')})`)
    assert.equal(afterTop, 89, `tbody capture changed scrollTop to ${afterTop}`)
    console.log(`PASS scroll-tbody popup=header(${th.join(',')})/body(${tb.join(',')}) scrollTop=${afterTop}`)
    await page.close()
  }

  // 6. Nested scroll containers (outer scrollTop = 60, inner scrollTop = 89) — Popup
  {
    const nestedHtml = `
      <div id="outer" style="height:150px;overflow-y:auto">
        <div style="height:60px;background:#dc2626"></div>
        <div id="inner" style="height:120px;overflow-y:auto">
          <div style="height:89px;background:#dc2626"></div>
          <div style="height:120px;background:#16a34a"></div>
        </div>
        <div style="height:120px;background:#2563eb"></div>
      </div>`
    const page = await setupScrollPage(browser, nestedHtml)
    const before = await page.evaluate(() => {
      const doc = document.querySelector('iframe').contentDocument
      const outer = doc.querySelector('#outer')
      const inner = doc.querySelector('#inner')
      outer.scrollTop = 60
      inner.scrollTop = 89
      return { outer: outer.scrollTop, inner: inner.scrollTop }
    })
    assert.deepEqual(before, { outer: 60, inner: 89 }, `failed to set nested scroll offsets: ${JSON.stringify(before)}`)
    const res = await page.evaluate(() => window.probePopup(document.querySelector('iframe')))
    assert.equal(res.ok, true, `nested popup failed: ${res.error}`)
    savePng(evidenceDir, 'scroll-nested-popup.png', res.png)
    const [px] = await samplePixels(page, res.png, [[120, 50]])
    const after = await page.evaluate(() => {
      const doc = document.querySelector('iframe').contentDocument
      return { outer: doc.querySelector('#outer').scrollTop, inner: doc.querySelector('#inner').scrollTop }
    })
    assert.ok(isGreen(px), `nested popup expected green at (120,50), got rgba(${px.join(',')})`)
    assert.equal(after.outer, 60, `nested capture changed outer scrollTop to ${after.outer}`)
    assert.equal(after.inner, 89, `nested capture changed inner scrollTop to ${after.inner}`)
    console.log(`PASS scroll-nested popup=rgba(${px.join(',')}) outer=${after.outer} inner=${after.inner}`)
    await page.close()
  }
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
    args: ['--no-sandbox']
  })
  try {
    const cases = [
      'svg',
      'xlink',
      'forced failure',
      'nested srcdoc',
      'same-origin iframe',
      'shadow',
      'pseudo content',
      'pseudo background',
      'quoted paren url',
      'style @import',
      'style font-face used',
      'img srcset remote',
      'picture source srcset',
      'srcset data comma',
      'nested data svg',
      'video poster remote',
      'safe content'
    ]
    for (const name of cases)
      for (const filterHidden of [true, false]) {
        const page = await browser.newPage()
        const requests = []
        await page.route('https://example.com/**', (route) => {
          requests.push(route.request().url())
          return route.fulfill({ status: 404, body: '' })
        })
        await page.setContent(
          '<main id="root" style="width:400px;height:200px"><iframe sandbox="allow-same-origin" style="width:350px;height:150px"></iframe></main>'
        )
        await page.addScriptTag({ path: bundle })
        await page.evaluate(
          ({ name, filterHidden, placeholder }) => {
            const remote = `https://example.com/${encodeURIComponent(name)}/${filterHidden}/collect?secret=VALUE`
            const contents = {
              svg: `<div><svg width="10" height="10"><image href="${remote}"/></svg></div>`,
              xlink: `<svg width="10" height="10" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="${remote}"/></svg>`,
              'forced failure': `<svg><image href="${remote}"/></svg>`,
              'nested srcdoc': `<iframe srcdoc="&lt;img src='${remote}'&gt;"></iframe>`,
              'same-origin iframe': '<iframe></iframe>',
              shadow: '<div id="host"></div>',
              'pseudo content': `<style>div::before{content:url('${remote}')}</style><div>hello</div>`,
              'pseudo background': `<style>div::after{content:'';background-image:url('${remote}');display:block;width:20px;height:20px}</style><div>hello</div>`,
              'quoted paren url': `<style>div{background-image:url('${remote})b.png');width:20px;height:20px}</style><div>hello</div>`,
              'style @import': `<style>@import url('${remote}');</style><div>hello</div>`,
              'style font-face used': `<style>@font-face{font-family:BypassProbe;src:url('${remote}')}</style><div style="font-family:BypassProbe">hello</div>`,
              'img srcset remote': `<img src="data:," srcset="${remote} 1x">`,
              'picture source srcset': `<picture><source srcset="${remote} 1x"><img src="data:,"></picture>`,
              'srcset data comma': `<img srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw== 1x, ${remote} 2x">`,
              'nested data svg': `<img src="data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><image href='${remote}'/></svg>`)}">`,
              'video poster remote': `<video poster="${remote}"></video>`,
              'safe content': `<main style="background:#fff;color:#000">Safe text<img src="${placeholder}"></main>`
            }
            document.querySelector('iframe').srcdoc =
              `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob: file:; style-src 'unsafe-inline'">${contents[name]}`
          },
          { name, filterHidden, placeholder }
        )
        await page.waitForTimeout(100)
        await page.evaluate(
          ({ name }) => {
            const doc = document.querySelector('iframe').contentDocument
            if (name === 'shadow')
              doc.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML =
                '<svg><image href="https://example.com/shadow-resource"/></svg>'
            if (name === 'same-origin iframe')
              doc.querySelector('iframe').contentDocument.body.innerHTML =
                '<svg><image href="https://example.com/nested-resource"/></svg>'
          },
          { name }
        )
        const before = requests.length
        const result = await page.evaluate(
          ({ name, filterHidden }) =>
            window.probe(
              document.querySelector('#root'),
              document.querySelector('iframe'),
              name === 'forced failure',
              filterHidden
            ),
          { name, filterHidden }
        )
        assert.equal(before, 0, `${name}: preview made a request`)
        assert.deepEqual(requests, [], `${name}: export made a request`)
        const safe = [
          'svg',
          'xlink',
          'quoted paren url',
          'style @import',
          'style font-face used',
          'img srcset remote',
          'picture source srcset',
          'srcset data comma',
          'nested data svg',
          'video poster remote',
          'safe content'
        ].includes(name)
        assert.equal(result.ok, safe, `${name}: ${result.error}`)
        if (safe) {
          assert.equal(await page.locator('iframe').evaluate((el) => el.style.display), '')
          assert.equal(await page.locator('#root > img').count(), 0)
          fs.writeFileSync(
            path.join(tmp, `${name}-${filterHidden}.png`),
            Buffer.from(result.png.split(',')[1], 'base64')
          )
        }
        console.log(`PASS ${name}, outer filter=${filterHidden}`)
        await page.close()
      }
    await runSrcsetCases(browser)
    await runScrollRegressionCases(browser)
    console.log(`Rendered evidence: ${evidenceDir} (security: ${tmp})`)
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
