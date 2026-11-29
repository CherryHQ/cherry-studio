# Recording Through CDP

Encoding needs ffmpeg. Check `command -v ffmpeg` before recording; when it is missing, ask the user
whether to install it, for example with `brew install ffmpeg` on macOS, and record only after they
decide.

`Page.startScreencast` streams the renderer's frames over CDP. Put this in the connection script
from [SKILL.md](../SKILL.md), with `fs` required alongside `path`:

```js
const outDir = '<frames_dir>'
const session = await page.context().newCDPSession(page)
const frames = []
session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
  frames.push({ data, t: metadata.timestamp })
  session.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
})
await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 })
await page.waitForTimeout(500)

// the steps to record, for example scrolling a panel to its end

await page.waitForTimeout(1000)
await session.send('Page.stopScreencast')
const end = Date.now() / 1000

fs.mkdirSync(outDir, { recursive: true })
const list = []
frames.forEach((f, i) => {
  const file = path.join(outDir, `frame-${String(i).padStart(4, '0')}.png`)
  fs.writeFileSync(file, Buffer.from(f.data, 'base64'))
  const next = frames[i + 1]?.t ?? end
  list.push(`file '${file}'`, `duration ${(next - f.t).toFixed(6)}`)
})
// The concat demuxer ignores the last duration unless the last file is listed again.
list.push(list.at(-2))
fs.writeFileSync(path.join(outDir, 'frames.txt'), list.join('\n'))
console.log(`${frames.length} frames, ${(end - frames[0].t).toFixed(3)} s`)
```

Frames arrive only when the page repaints, so each frame lasts until the next one arrives, and the
last until recording stops; the waits at both ends hold the opening and closing states on screen.
Keep the window unminimized and on screen: a hidden window may stop painting and drop frames.

Encode from the frame list, passing the printed length as `-t`: the repeated last file otherwise
adds about a second. Crop coordinates are device pixels: CSS pixels times `window.devicePixelRatio`.

```bash
# GIF
ffmpeg -f concat -safe 0 -i <frames_dir>/frames.txt -t <seconds> \
  -vf "crop=<w>:<h>:<x>:<y>,fps=12,split[a][b];[a]palettegen[p];[b][p]paletteuse" <out>.gif

# MP4, which takes no alt text on GitHub
ffmpeg -f concat -safe 0 -i <frames_dir>/frames.txt -t <seconds> \
  -vf "crop=<w>:<h>:<x>:<y>,fps=30,format=yuv420p,scale=trunc(iw/2)*2:trunc(ih/2)*2" \
  -c:v libx264 -movflags +faststart <out>.mp4
```
