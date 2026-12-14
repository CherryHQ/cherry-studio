---
'@cherrystudio/gen-ui-protocol': minor
---

Reshape the package into four entries. `readGenUi` reads text or a stored input, complete or still arriving, into a document whose nodes carry Tab labels, Image sources and pending state, Table cells, Metric tones and Lucide icon names. `resolveGenUiForm` gives each field's value and each Button's state; a Button now only waits for the required fields its message references. `genUiToMarkdown` writes the UI as Markdown, and `checkGenUi` checks a written UI, including image files in a conversation that cannot show them. `genUiCatalogIndex` and `GEN_UI_FENCE_LANGUAGE` are new. Breaking: `buildGenUiView`, `findGenUiIssues`, `composeGenUiMessage`, `formatGenUiFieldValue`, `genUiPlaceholders`, `isGenUiField`, `genUiImageSource`, `genUiMetricTone`, `genUiElementSchema`, `GEN_UI_FIELD_TYPES` and `GEN_UI_LUCIDE_ICONS` are no longer exported.
