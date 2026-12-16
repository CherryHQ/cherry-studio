---
'@cherrystudio/gen-ui-protocol': minor
---

Add the `Image` component, which shows a picture from an http(s) URL or a local file path, and `genUiImageSource`, which tells the two apart and refuses any other source. `buildGenUiView` now returns `last`, the element written last, so a reader can wait for a complete address while the input streams.
