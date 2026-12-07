# In-app evidence for #26759 / PR #26762

Middle-clicking a conversation row opens it in a new tab **and**, on Linux, Chromium pastes the
PRIMARY selection into the chat composer. These captures show the bug on the PR base commit and the
behaviour on the PR head commit, both taken **inside a real Cherry Studio build**, not a harness.

## Environment (identical for both commits)

| Item | Value |
| --- | --- |
| OS | Ubuntu 24.04.5 LTS, aarch64 (Cua Spaces `linux-vm`) |
| Display backend | X11 only (`DISPLAY=:1`, no Wayland session), screen 1280x800 |
| App | `CHERRY_EDITION=global` build of this repo, `electron-vite build` then `electron-vite preview --skipBuild` |
| Electron UA | `Mozilla/5.0 (X11; Linux aarch64) … CherryStudio/2.2.6` |
| Window | 1184x737 at (48,56); viewport 1152x695; DPR 1 |
| UI language | English (`--lang=en-US`) |
| Profile | Fresh user-data dir per build (`CS_DEV_PROFILE_ROOT` + `CS_DEV_USER_DATA_SUFFIX`), so no leftover state |
| Base commit | `20350e6afc389868bd79ee879ff53cda7b7bcc9d` |
| Head commit | `013d4b73f899098b5ffbf3d87c36624d8ead5d07` |
| Input | `xclip` writes the PRIMARY selection; `xdotool mousedown 2` / `mouseup 2` produce real X11 middle-button events on the app window |
| Canary | PRIMARY selection text `PRIMARY_MARKER_26759` on the base run and `PRIMARY_CANARY_26759` on the head run; draft typed into the composer before the click (`draft-26759` on base, `DRAFT_KEEP_26759` / `DRAFT_AGENT_26759` on head) |

Steps per run: launch the app with a fresh profile, dismiss onboarding, open **Chat**, create two
topics through the app's own data API, pin both from the row context menu (**Add to Sidebar**),
put a draft in the composer of the open tab, set the PRIMARY selection, then middle-press the target
row. Nothing is stubbed and no event is dispatched from JavaScript for the captures below.

## Base `20350e6afc`

| File | Scenario | Observed |
| --- | --- | --- |
| `base-1-compact-before.png` | compact sidebar, `Pinned Beta` tab active with draft `DRAFT_KEEP_26759` | before the press |
| `base-2-compact-after-paste.png` | same, middle-press the `Pinned Beta` rail icon | new tab opened **and** its composer contains `PRIMARY_MARKER_26759` |
| `base-3-original-tab-draft-intact.png` | back to the original tab | draft `draft-26759` unchanged, so the paste landed in the new tab |
| `base-4-expanded-before.png` | full sidebar layout, composer draft set | before the press |
| `base-5-expanded-after-paste.png` | same, middle-press the `Pinned Beta` row | new tab opened **and** composer contains the PRIMARY text twice |
| `base-6-agent-row-before.png` | agent session list, one session active with a draft | before the press |
| `base-7-agent-row-after-paste.png` | middle-press the inactive session row | new tab opened **and** composer contains `PRIMARY_MARKER_26759` |

Base also records the event state on the sidebar rows: `mousedown` is already cancelled there while
the paste still lands, so the press cancellation is irrelevant to the paste.

## Head `013d4b73f8`

| File | Scenario | Observed |
| --- | --- | --- |
| `head-1-compact-before.png` | compact sidebar, `Pinned Beta` active, draft `DRAFT_KEEP_26759`, PRIMARY set | before the press |
| `head-2-compact-after-no-paste.png` | middle-press the `Pinned Alpha` rail icon | one new tab opened, composer empty, no PRIMARY text |
| `head-3-expanded-before.png` | full sidebar layout, draft in the active tab | before the press |
| `head-4-expanded-after-no-paste.png` | middle-press the inactive `Pinned Alpha` sidebar row | one new tab opened, composer empty, no PRIMARY text |
| `head-5-agent-row-before.png` | agent session list, active session with draft `DRAFT_AGENT_26759` | before the press |
| `head-6-agent-row-after-no-paste.png` | middle-press the inactive session row | one new tab opened, composer empty, no PRIMARY text |
| `head-7-control-composer-middle-paste.png` | middle-press **inside** the composer | PRIMARY text is pasted, so middle-click paste itself still works |

Event log recorded in the page on head during the three middle presses (`mousedown`, `mouseup`,
`auxclick`, all with `button === 1`):

| Target | mousedown defaultPrevented | mouseup defaultPrevented | auxclick defaultPrevented | Tabs |
| --- | --- | --- | --- | --- |
| compact sidebar rail icon | true | true | true | +1 (new tab) |
| expanded sidebar row | true | true | true | +1 (new tab) |
| agent session row | true | true | true | +1 (new tab) |

Base, same instrumentation on the same kind of rows, reports `defaultPrevented = false` for the
release and still pastes, which is why the fix keeps cancelling the release on every non-renaming row
and only narrows the press cancellation to rows that can actually open a tab.

## Reproduce

```bash
# inside the VM, repo at the commit under test
pnpm exec dotenv -v CHERRY_EDITION=global -- electron-vite build
CS_DEV_PROFILE_ROOT=$HOME/profiles/ev-head CS_DEV_USER_DATA_SUFFIX=Ev26759 \
  pnpm exec electron-vite preview --skipBuild -- --remote-debugging-port=9223 --lang=en-US --no-sandbox
printf 'PRIMARY_CANARY_26759' | xclip -selection primary
xdotool mousemove --window "$WID" 41 320   # row centre in window coordinates
xdotool mousedown 2; sleep 0.2; xdotool mouseup 2
```
