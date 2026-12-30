# Reuse the current tab in sidebar navigation mode

## Problem

Sidebar shortcuts already use the current tab for ordinary navigation, but the main-window route dispatcher and cross-window conversation dispatcher can create tabs. Notifications use both dispatchers: conversation targets carry an optional message ID; settings and Knowledge targets use routes. Other ordinary entry points can bypass these dispatchers and call the raw tab API.

## Behavior

- In sidebar mode, ordinary in-app navigation replaces the active, unpinned tab's destination without adding a tab. Keep its ID and refresh destination-specific title, icon, and metadata. Other tabs stay intact.
- If the target is already active, do not unnecessarily reset the page. If the active tab is pinned, leave it intact and use the existing reuse/open behavior. Also fall back to that behavior when there is no eligible active tab.
- Derive sidebar mode from the same layout state as the account menu. In top-tab mode preserve the existing routing, tab creation, and exact-route or feature-specific reuse rules.
- Keep explicit new-tab, new-window, and tab-attachment operations unchanged. Preserve notification read state, valid-target checks, optional message and task-run positioning, and existing cross-window conversation ownership. Apply the replacement rule when ordinary navigation is handled in the main window, not in detached windows.

## Implementation boundary

Reuse the existing tab-update operation and keep raw tab creation mode-independent. Apply the mode-aware current-tab rule at ordinary navigation entry points, including inbound main routes, inbound conversation targets, and renderer entry points that currently bypass those dispatchers. Do not duplicate the policy in individual notification components. Keep route normalization and conversation message-location handling in their existing owners. Do not change persisted schemas or IPC contracts.

## Verification

- On the pre-fix implementation, reproduce a notification opening a different conversation or an internal route with a new tab while the sidebar is visible. After the fix, verify that the active tab ID and count stay unchanged and that the destination is shown.
- Exercise OS notification activation and notification-center activation with conversation and non-conversation targets. Verify that a conversation message ID still locates the requested message and that route query parameters survive the jump.
- Exercise representative non-notification navigation, the pinned-tab fallback, explicit new-tab actions, and the same destination in top-tab mode. Confirm that pinned and unrelated tabs are untouched.
