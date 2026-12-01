# Replay examples

## UI regression in the Skills search field

The [duplicate clear button fix](https://github.com/CherryHQ/cherry-studio/pull/26033) is a one-file change. Use baseline `cad2b7ade30e0cf6a835223fc5b26acfd59594e7` and candidate `2dc66685f4d2`. In a scratch worktree, start each revision with a fresh development profile using [Electron Instance Management](../../cherry-electron-dev/references/electron-instance.md). Keep the same Electron version, language, theme, and viewport.

1. Skip onboarding. Open the account menu, then **Settings → Skills → Search**. Type `cherry` and wait for the search field to finish expanding.
2. Capture the populated field with [capture-ui](../../capture-ui/SKILL.md). On the baseline, expect the Chromium cancel button and the app's clear button. On the candidate, expect one clear button. Chromium DevTools can corroborate this by showing whether the `::-webkit-search-cancel-button` in the input's user-agent shadow tree has a layout box.
3. Click the app's **Clear** button on each side. Check that the field closes and focus returns to **Search**. Keep both images and the observations, then stop only the test-owned process.

To script those steps, use the same [capture steps](settings-search.mjs) from the verification skill on both revisions. Run the current `capture-ui` script with the historical repository root as its working directory. Use the native viewport so the clip uses the same layout coordinates as the search field. Set `CAPTURE_SCRIPT` and `REPLAY_SCRIPT` to the absolute paths of the current `capture.mjs` and `settings-search.mjs`, `CDP_PORT` to the verified port, and `OUT_DIR` to a separate location for each revision outside the scratch worktree.

```bash
node "$CAPTURE_SCRIPT" run "$REPLAY_SCRIPT" --port "$CDP_PORT" \
  --target /windows/main/index.html --out "$OUT_DIR"
```

The script supports English and Simplified Chinese. Compare `search-controls.png` and the JSON result on both sides. Expect `nativeCancelBox` to be `[10,10]` on the baseline and `null` on the candidate for the pinned Electron version. The clear action and focus assertions run on both sides.

## Performance of the unused-translation check

Replay the scan portion of [the CI validation optimization](https://github.com/CherryHQ/cherry-studio/pull/25694). Use a scratch worktree at `80a6f8dca1584ea14d957bea75d4a6963e4ffafc` as the fixed input tree and install its locked dependencies. Use the `scripts/i18n-check-unused.ts` from that commit as the baseline scanner, and the same file from `7122c967b400d2da86bbe5fab21bf2cd90276a8c` as the candidate. Extract each version with `git show <revision>:scripts/i18n-check-unused.ts` and switch only that file in the scratch tree. The candidate commit also changes scanned files, so holding the input tree fixed isolates the scanner change.

1. On the same machine with the same Node, pnpm, and `TRANSLATION_BASE_LOCALE=en-us`, use comparable warm-up runs and alternate `pnpm i18n:unused:check`. Follow the [benchmark protocol](../SKILL.md#benchmark-protocol) for sample count. For each run, save wall time, exit status, and complete stdout and stderr outside the worktree.
2. Compare the catalog output on both sides. Equivalent findings and a successful scan on each side are prerequisites for a speedup claim. Investigate changes to the work or failures before comparing timings.
3. Report the median and range in seconds, sample count, delta, and raw runs. Restore the baseline scanner or remove the scratch worktree afterward. This measures the translation scan command. Use hosted job measurements for claims about total CI time.
