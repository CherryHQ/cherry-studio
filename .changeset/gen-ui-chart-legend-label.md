---
'@cherrystudio/gen-ui-protocol': patch
---

Add an optional `legendLabel` prop to the generated `Chart` node so the pie legend's keyboard toggle group gets an accessible name; the conversation renderer supplies the app's localized default when a payload omits it.
