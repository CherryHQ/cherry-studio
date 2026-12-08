# PR #26877 — before/after capture

Evidence for the Translate page change that surfaces an unavailable managed translation model (Issue #26815).

- Base `a32ef18ca00` / head `7f5908002a4`, both exercised in a development instance of the checkout (electron-vite dev over CDP).
- Environment: macOS 27.2.1 (arm64), UI language English (en-US), dark theme, window 1440 × 889 CSS px (captures 2880 × 1778 at 2× DPR).
- State under test: signed out, `cherryai-subscription::claude-sonnet-4-5` retained as `feature.translate.model_id`.
- Scenario: Translate → type `Good morning, this is a translation smoke test.` → press **Translate**. The main process rejects with `ModelUnavailableError: Cherry Cloud model is unavailable` in both revisions.

| File | Revision | What it shows |
| --- | --- | --- |
| `base-after.png` | `a32ef18ca00` | The request failed and the page shows nothing: no alert, no toast, toolbar unchanged. |
| `head-after.png` | `7f5908002a4` | Same failure surfaced in place: *The selected model is unavailable* plus **Switch model**. |
| `head-switched.png` | `7f5908002a4` | After choosing the free `Qwen` model through **Switch model**: alert gone, regular icon + name picker back. |
