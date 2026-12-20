---
'@cherrystudio/gen-ui-protocol': minor
---

`buildGenUiView` takes `{ streaming: true }` to hold back half-written short components and count the Grid children still to come. Style tokens now come before content in every component, so a streaming element keeps its look.
