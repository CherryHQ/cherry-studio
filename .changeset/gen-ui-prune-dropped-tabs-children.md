---
'@cherrystudio/gen-ui-protocol': patch
---

Prune dropped non-Tab child subtrees from `buildGenUiView()` so unrendered elements and fields do not remain in `view.elements` or `view.fields`.
