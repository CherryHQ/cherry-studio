---
'@cherrystudio/gen-ui-protocol': minor
---

Reshape the package into four entries. `readGenUi` reads `render_ui` tool arguments as text or a stored input, complete or still arriving, into a document whose Image nodes carry their source and pending state and whose Metric nodes carry their tone; every other node keeps the props the model wrote. `resolveGenUiForm` gives each field's value and each Button's state; a Button now only waits for the required fields its message references, and never sends a blank message. `genUiToMarkdown` writes the UI as Markdown. `collectGenUiIssues` and `formatGenUiIssue` stay the check. Breaking: `buildGenUiView`, `findGenUiIssues`, `composeGenUiMessage`, `formatGenUiFieldValue`, `genUiPlaceholders`, `isGenUiField`, `genUiImageSource`, `genUiMetricTone`, `genUiElementSchema` and `GEN_UI_FIELD_TYPES` are no longer exported.
