# Replay examples

## UI regression in the Skills search field

The [duplicate clear button fix](https://github.com/CherryHQ/cherry-studio/pull/26033) is a one-file change. Use baseline `cad2b7ade30e0cf6a835223fc5b26acfd59594e7` and candidate `2dc66685f4d2`. In a scratch worktree, start each revision with a fresh development profile using [Electron Instance Management](../../cherry-electron-dev/references/electron-instance.md). Keep the same Electron version, language, theme, and viewport.

1. Skip onboarding. Open the account menu, then **Settings → Skills → Search**. Type `cherry` and wait for the search field to finish expanding.
2. Capture the populated field with [capture-ui](../../capture-ui/SKILL.md). On the baseline, expect the Chromium cancel button and the app's clear button. On the candidate, expect one clear button. Chromium DevTools can corroborate this by showing whether the `::-webkit-search-cancel-button` in the input's user-agent shadow tree has a layout box.
3. Click the app's **Clear** button on each side. Check that the field closes and focus returns to **Search**. Keep both images and the observations, then stop only the test-owned process.

## Performance of the unused-translation check

Replay the scan portion of [the CI validation optimization](https://github.com/CherryHQ/cherry-studio/pull/25694) on baseline `80a6f8dca1584ea14d957bea75d4a6963e4ffafc` and candidate `7122c967b400d2da86bbe5fab21bf2cd90276a8c`. Install the locked dependencies in both worktrees and use the same Node and pnpm versions. Keep the source trees clean and use a quiet machine.

1. Warm both sides once, then alternate `pnpm i18n:unused:check` runs. For each run, save wall time, exit status, and complete stdout and stderr outside the worktree.
2. Compare the catalog output on both sides. Equivalent findings and a successful scan on each side are prerequisites for a speedup claim. Investigate changes to the work or failures before comparing timings.
3. Report the median and range in seconds, sample count, delta, and raw runs. This measures the translation scan command, with the same workload on each side. Use hosted job measurements for claims about total CI time.
