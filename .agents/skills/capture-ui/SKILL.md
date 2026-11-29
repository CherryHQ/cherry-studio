---
name: capture-ui
description: Take screenshots, GIFs, or videos of the running Cherry Studio app. Use when a task needs a still image or a recording of its UI.
---

# Capturing Cherry Studio UI

Get a verified CDP endpoint and the exact target through `cherry-electron-dev`, which owns instance
discovery and launch. Capture through that endpoint: it reaches only the renderer, so the desktop
and other windows stay out of frame and focus stays where it is.

Save capture scripts outside the repository and run them from the repository root, so
`@playwright/test` resolves:

```js
const path = require('node:path')
const { createRequire } = require('node:module')
const { chromium } = createRequire(path.join(process.cwd(), 'package.json'))('@playwright/test')

;(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:<cdp_port>')
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('<target_path>'))

  // capture here

  // Exit instead of closing the browser, which belongs to the running app.
  process.exit(0)
})()
```

## Screenshot

```js
await page.screenshot({ path: '<out>.png', clip: { x, y, width, height } })
```

`clip` takes CSS pixels; the file comes out in device pixels (`window.devicePixelRatio` times
larger). Clip at capture time rather than cropping afterwards.

The shared `ScrollArea` hides its scrollbar 1.5 s after scrolling stops. To keep the thumb in a
still, scroll last and take the screenshot right after.

## Annotations

To show what the screen does not, such as keyboard focus without a focus ring or the keys
pressed, append an overlay element to `body` before capturing. Give it `pointer-events: none` and
`aria-hidden="true"`, and no `tabindex`, so it takes no clicks or focus. Remove it afterwards.

## Window Size

For a state that depends on the window size, such as content that overflows only in a shorter
window, set the page's viewport with `await page.setViewportSize({ width, height })`. It reflows the
page without resizing the window, and ends when the script disconnects.

## GIF or Video

Record through CDP screencast and encode with ffmpeg, as in
[references/recording.md](references/recording.md). A GIF plays inline and loops, which suits a few
seconds; an MP4 plays in a player and suits longer flows.

## Outside the Renderer

The Dock, native menus, notifications, and system dialogs are not in the renderer. Only macOS
`screencapture` reaches them, and it records the real screen, including whatever else is on it, and
may need the window in front. Ask the user before using it.

## Check the Output

Open every image. For a recording, look at its first and last frames and its duration
(`ffprobe -show_entries format=duration`), so a dropped or frozen capture is caught before anyone
else sees it.

Store captures where the calling workflow keeps its artifacts, or under `.context/capture-ui/`.
